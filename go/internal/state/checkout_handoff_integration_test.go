//go:build integration && (linux || darwin)

package state

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

// Each operator gets a separate clone, SQLite database and browser review
// store. Only Git commits cross the boundary, through a third local repo.
type volumeOperator struct {
	*applyFixture
	app, upstream string
	q             CheckoutVolume
}

func independentCheckouts(t *testing.T) (*volumeOperator, *volumeOperator) {
	t.Helper()
	start, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	first := newBrowserFixture(t, "scoped")
	q := cloneVolumeCheckout(t, first, true, true)
	app, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	upstream := filepath.Join(first.dir, "source")
	t.Chdir(start)
	second := newBrowserFixture(t, "scoped")
	second.edit(t, "hypervibe.db", "UPDATE projects SET git_remote_url=? WHERE id=?", checkoutOrigin, second.ProjectID)
	clone := filepath.Join(second.dir, "app")
	checkoutGit(t, second.dir, "clone", "-q", "--local", "--no-hardlinks", upstream, clone)
	checkoutGit(t, clone, "remote", "set-url", "origin", checkoutOrigin)
	if second.ProjectID == first.ProjectID || second.EnvironmentID == first.EnvironmentID {
		t.Fatal("profiles share local identities")
	}
	return &volumeOperator{first, app, upstream, q}, &volumeOperator{second, clone, upstream, q}
}

func (p *volumeOperator) use(t *testing.T) {
	t.Helper()
	t.Chdir(p.app)
	t.Setenv("HYPERVIBE_DATA_DIR", p.dir)
}

func fastForwardCheckout(t *testing.T, to, from string) string {
	t.Helper()
	from, err := filepath.Abs(from)
	if err != nil {
		t.Fatal(err)
	}
	checkoutGit(t, to, "fetch", "-q", "--no-tags", from, "HEAD")
	checkoutGit(t, to, "merge", "--ff-only", "-q", "FETCH_HEAD")
	return checkoutGit(t, to, "rev-parse", "HEAD")
}

func (p *volumeOperator) publish(t *testing.T) {
	t.Helper()
	checkoutGit(t, p.app, "add", "--", checkoutBindings)
	checkoutGit(t, p.app, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Share volume recovery")
	p.q.Commit = fastForwardCheckout(t, p.upstream, p.app)
}

func (p *volumeOperator) pull(t *testing.T) {
	t.Helper()
	p.use(t)
	p.q.Commit = fastForwardCheckout(t, p.app, p.upstream)
}

func (p *volumeOperator) importVolume(t *testing.T) retainedMount {
	t.Helper()
	before := p.snapshotSync(t)
	if err := SyncCheckoutVolume(t.Context(), p.db, p.q); err != nil {
		t.Fatal(err)
	}
	after := p.snapshotSync(t)
	if !os.SameFile(before.file, after.file) || !bytes.Equal(before.contents, after.contents) {
		t.Fatal("import changed the checkout")
	}
	p.unchangedSync(t, p.q, false)
	return p.inspectExport(t, p.q.Commit)
}

func (p *volumeOperator) interrupt(t *testing.T, acknowledged bool) {
	t.Helper()
	p.use(t)
	c := p.executionClaim(t, p.Staged, "")
	d := testDriver()
	d.WriteIfAbsent = func(_ context.Context, a VolumeChange) (VolumeWrite, error) {
		result := p.dispatchComponent(t, a)
		if a.Target.Component == "network" {
			if !acknowledged {
				return VolumeWrite{}, context.DeadlineExceeded
			}
			return result, context.DeadlineExceeded
		}
		return result, nil
	}
	if err := c.ExecuteCheckout(t.Context(), d, p.q); err == nil {
		t.Fatal("expected an interrupted network create")
	}
	p.checkDispatches(t, "filesystem\nnetwork\n")
	p.inspectExport(t, "export:"+p.q.Commit)
}

func TestCheckoutHandoffVerifiedNetwork(t *testing.T) {
	a, b := independentCheckouts(t)
	a.interrupt(t, true)
	a.publish(t)
	b.pull(t)
	b.db = b.open(t)
	got := b.importVolume(t)
	if got.Components["network"] != (volumeIdentity{planner.Identified, "net-1"}) {
		t.Fatal("lost acknowledged network")
	}
	// A fresh review verifies the exact ID without a write capability.
	c := b.resumeComponents(t, b.replanComponents(t, "network"), got.Components)
	if err := c.ExecuteCheckout(t.Context(), testDriver(), b.q); err != nil {
		t.Fatal(err)
	}
	b.publish(t)
	a.pull(t)
	var advances bool
	a.typescript(t, map[string]string{"operation": "advances", "id": a.First, "checkout": a.app, "published": a.q.Commit}, &advances)
	if !advances {
		t.Fatal("the shipping reader could not confirm the first operator's export in Git history")
	}
	got = a.importVolume(t)
	if got.Components["network"] != (volumeIdentity{planner.Bound, "net-1"}) {
		t.Fatal("missed teammate verification")
	}
	a.checkDispatches(t, "filesystem\nnetwork\n")
	attachment := a.resumeComponents(t, a.replanComponents(t, "attachment"), got.Components)
	d := testDriver()
	d.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		if change.Prerequisites["network"] != "net-1" || change.Prerequisites["filesystem"] != "disk-1" {
			t.Fatal("attachment lost the shared prerequisites")
		}
		return a.dispatchComponent(t, change), nil
	}
	if err := attachment.ExecuteCheckout(t.Context(), d, a.q); err != nil {
		t.Fatal(err)
	}
	a.publish(t)
	b.pull(t)
	b.importVolume(t)
	b.replanComponents(t, "noop")
	a.checkDispatches(t, "filesystem\nnetwork\nattachment\n")
}

func TestCheckoutHandoffUnknownOutcome(t *testing.T) {
	a, b := independentCheckouts(t)
	a.interrupt(t, false)
	a.publish(t)
	b.pull(t)
	b.db = b.open(t)
	got := b.importVolume(t)
	if got.Components["network"] != (volumeIdentity{State: planner.Creating}) {
		t.Fatal("lost unresolved network intent")
	}
	b.replanComponents(t, "blocked")
	checkoutDecisions(t, b.q, "filesystem=disk-1 noop", "blocked")
	a.checkDispatches(t, "filesystem\nnetwork\n")
}

func TestCheckoutHandoffStaleApproval(t *testing.T) {
	a, b := independentCheckouts(t)
	b.use(t)
	c := b.executionClaim(t, b.Staged, "")
	a.interrupt(t, false)
	b.use(t)
	d := testDriver()
	// A missing result may not be visible to a provider lookup yet.
	d.Observe = func(_ context.Context, target planner.VolumeTarget, _ string) (planner.VolumeObservation, error) {
		a.publish(t)
		return target.Absent(), nil
	}
	d.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		t.Fatal("stale approval repeated a teammate's write")
		return VolumeWrite{}, nil
	}
	if err := c.ExecuteCheckout(t.Context(), d, b.q); err == nil {
		t.Fatal("accepted stale checkout")
	}
	b.checkSteps(t, c.ID(), "failed", false, startDisk, "volume:web:filesystem failure")
	b.pull(t)
	b.importVolume(t)
}

func TestCheckoutHandoffLatePublication(t *testing.T) {
	a, b := independentCheckouts(t)
	b.use(t)
	c := b.executionClaim(t, b.Staged, "")
	base := b.snapshotSync(t).contents
	spec := filepath.Join(a.app, ".hypervibe", "spec.json")
	raw, err := os.ReadFile(spec)
	if err != nil {
		t.Fatal(err)
	}
	writeCheckoutFile(t, spec, bytes.Replace(raw, []byte(`"volume":{"mountPath":"/data"}`), nil, 1))
	checkoutGit(t, a.app, "add", "--", ".hypervibe/spec.json")
	a.publish(t)

	// Expose the teammate's removal at the instant the intent reaches disk.
	if _, err := b.db.Exec(`CREATE TEMP TABLE publication (head TEXT, next TEXT);
		CREATE TEMP TRIGGER advance AFTER UPDATE ON environment_binding_sources
		WHEN NEW.source_commit='export:` + b.q.Commit + `' BEGIN UPDATE publication SET head=next; END`); err != nil {
		t.Fatal(err)
	}
	if _, err := b.db.Exec("INSERT INTO publication VALUES (?,?)", b.q.Commit, a.q.Commit); err != nil {
		t.Fatal(err)
	}
	b.q.PublishedHead = func(ctx context.Context, repository string) (string, error) {
		var head string
		err := b.db.QueryRowContext(ctx, "SELECT head FROM publication").Scan(&head)
		return head, err
	}
	d := testDriver()
	d.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		t.Fatal("dispatched a mount removed during intent publication")
		return VolumeWrite{}, nil
	}
	if err := c.ExecuteCheckout(t.Context(), d, b.q); err == nil {
		t.Fatal("accepted superseded mount")
	}
	b.checkSteps(t, c.ID(), "failed", false, startDisk, "volume:web:filesystem failure")
	if !bytes.Equal(base, b.snapshotSync(t).contents) || b.volume(t, false).Web.Identity.State != "" {
		t.Fatal("left an unattempted intent behind")
	}
	var sources int
	if err := b.db.QueryRow("SELECT count(*) FROM environment_binding_sources WHERE environment_id=?", b.EnvironmentID).Scan(&sources); err != nil || sources != 0 {
		t.Fatalf("recorded an unverified source: %d, %v", sources, err)
	}
}

func TestCheckoutHandoffRefusedConcurrentWrite(t *testing.T) {
	a, b := independentCheckouts(t)
	b.use(t)
	c := b.executionClaim(t, b.Staged, "")
	d := testDriver()
	// Both agents can observe absence before either acts. Have the other
	// operator win after this read. The simulated provider conditionally
	// refuses the losing create without mutating the existing resource.
	d.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
		absent := target.Absent()
		a.interrupt(t, true)
		b.use(t)
		return absent, nil
	}
	var refused bool
	d.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		if change.Target.Component != "filesystem" || refused {
			t.Fatal("unexpected write after refusal")
		}
		a.checkDispatches(t, "filesystem\nnetwork\n")
		refused = true
		return change.Attempt().Refused(), nil
	}
	base := b.snapshotSync(t)
	if err := c.ExecuteCheckout(t.Context(), d, b.q); err == nil || !refused {
		t.Fatalf("expected conditional refusal: %v", err)
	}
	if !bytes.Equal(b.snapshotSync(t).contents, base.contents) {
		t.Fatal("left a competing intent in the checkout")
	}
	b.checkSteps(t, c.ID(), "failed", false, startDisk, "volume:web:filesystem failure")
	a.publish(t)
	b.pull(t)
	b.importVolume(t)
	b.replanComponents(t, "network")
	a.checkDispatches(t, "filesystem\nnetwork\n")
}

func TestCheckoutHandoffUnpublishedResource(t *testing.T) {
	a, b := independentCheckouts(t)
	b.use(t)
	c := b.executionClaim(t, b.Staged, "")
	a.interrupt(t, true)
	b.use(t)
	d := testDriver()
	d.Observe = func(_ context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
		if target.Component != "filesystem" || id != "" {
			t.Fatal("unexpected observation")
		}
		return target.Present("disk-1", planner.VolumeStatus{PendingDeletion: new(false)}), nil
	}
	d.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		t.Fatal("repeated a visible create")
		return VolumeWrite{}, nil
	}
	if err := c.ExecuteCheckout(t.Context(), d, b.q); err == nil {
		t.Fatal("adopted unrecorded disk")
	}
	b.checkSteps(t, c.ID(), "failed", false)
	if b.volume(t, false).Web.Identity.State != "" {
		t.Fatal("saved an unowned disk")
	}
}

func TestCheckoutHandoffMissingEvidence(t *testing.T) {
	a, b := independentCheckouts(t)
	base := a.q.Commit
	a.interrupt(t, true)
	// A matching ID in a later bound file does not prove publication
	// of this computer's earlier identified state.
	raw := a.snapshotSync(t).contents
	modified := bytes.Replace(raw, []byte(`"identified"`), []byte(`"bound"`), 1)
	if bytes.Equal(raw, modified) {
		t.Fatal("no ID awaiting verification")
	}
	writeCheckoutFile(t, checkoutBindings, modified)
	a.publish(t)
	b.pull(t)
	b.db = b.open(t)
	b.importVolume(t)
	a.use(t)
	a.unchangedSync(t, a.q, true)
	var advances bool
	a.typescript(t, map[string]string{"operation": "advances", "id": a.First, "checkout": a.app, "published": a.q.Commit}, &advances)
	if advances {
		t.Fatal("shipping reader accepted unpublished intermediate state")
	}

	// Grafting a private draft into the local history must not prove publication.
	writeCheckoutFile(t, checkoutBindings, raw)
	checkoutGit(t, a.app, "add", "--", checkoutBindings)
	tree := checkoutGit(t, a.app, "write-tree")
	draft := checkoutGit(t, a.app, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
		"commit-tree", tree, "-p", base, "-m", "Private draft")
	writeCheckoutFile(t, checkoutBindings, modified)
	checkoutGit(t, a.app, "add", "--", checkoutBindings)
	writeCheckoutFile(t, filepath.Join(a.app, ".git", "info", "grafts"), []byte(a.q.Commit+" "+draft+"\n"))
	a.unchangedSync(t, a.q, true)
}

func TestCheckoutHandoffImportedSource(t *testing.T) {
	a, b := independentCheckouts(t)
	base := b.q.Commit
	a.interrupt(t, true)
	a.publish(t)
	b.pull(t)
	b.db = b.open(t)
	got := b.importVolume(t)
	original := b.q.Commit
	a.use(t)
	c := a.resumeComponents(t, a.replanComponents(t, "network"), got.Components)
	if err := c.ExecuteCheckout(t.Context(), testDriver(), a.q); err != nil {
		t.Fatal(err)
	}
	a.publish(t)
	b.pull(t)
	for _, reader := range []func(context.Context, string) (string, error){
		nil,
		func(context.Context, string) (string, error) { return b.q.Commit, context.DeadlineExceeded },
		func(context.Context, string) (string, error) { return "another-commit", nil },
	} {
		q := b.q
		q.PublishedHead = reader
		b.unchangedSync(t, q, true)
	}
	// Even a true ancestor cannot vouch for IDs that weren't in it.
	setSource := func(commit string) {
		t.Helper()
		if _, err := b.db.Exec("UPDATE environment_binding_sources SET source_commit=? WHERE environment_id=?", commit, b.EnvironmentID); err != nil {
			t.Fatal(err)
		}
	}
	for _, invalid := range []string{base, "export:pending:" + original} {
		setSource(invalid)
		b.unchangedSync(t, b.q, true)
	}
	setSource(original)
	q := b.q
	var competing struct{ Reason, ID string }
	q.PublishedHead = func(ctx context.Context, repository string) (string, error) {
		b.typescript(t, map[string]string{"operation": "reserve", "id": b.Independent}, &competing)
		return b.q.PublishedHead(ctx, repository)
	}
	b.unchangedSync(t, q, true)
	if competing.Reason != "reserved" {
		t.Fatal("publication lookup held the writer lock")
	}
	if _, err := b.db.Exec("UPDATE runs SET status='succeeded' WHERE id=?", competing.ID); err != nil {
		t.Fatal(err)
	}
	got = b.importVolume(t)
	if got.Components["network"] != (volumeIdentity{planner.Bound, "net-1"}) {
		t.Fatal("could not advance imported record")
	}
}
