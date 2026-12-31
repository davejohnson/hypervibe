//go:build integration && (linux || darwin)

package state

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

func checkoutExecution(t *testing.T, staged bool) (*applyFixture, CheckoutVolume, ApplyClaim) {
	t.Helper()
	f := newBrowserFixture(t, "scoped")
	q := cloneVolumeCheckout(t, f, staged, true)
	t.Setenv("HYPERVIBE_DATA_DIR", f.dir)
	id := f.First
	if staged {
		id = f.Staged
	}
	return f, q, f.executionClaim(t, id, "")
}

func TestCheckoutExecutionOrdersWrites(t *testing.T) {
	f, q, c := checkoutExecution(t, true)
	driver := testDriver()
	source := "export:" + q.Commit
	ids := map[string]string{"filesystem": "disk-1", "network": "net-1"}
	var writes, verified int
	driver.WriteIfAbsent = func(_ context.Context, a VolumeChange) (VolumeWrite, error) {
		stored := f.inspectExport(t, source).Components
		key := a.Target.Component
		if stored[key] != (volumeIdentity{State: planner.Creating}) || verified != writes {
			t.Fatalf("released %s before the intent or previous verification: %v", key, stored)
		}
		if key == "network" && stored["filesystem"] != (volumeIdentity{planner.Bound, "disk-1"}) {
			t.Fatal("advanced before exporting the verified disk")
		}
		writes++
		return a.Attempt().Acknowledged(ids[key]), nil
	}
	driver.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
		if id != "" {
			stored := f.inspectExport(t, source).Components
			if stored[target.Component] != (volumeIdentity{planner.Identified, id}) || id != ids[target.Component] {
				t.Fatalf("verification started without the exact ID: %v", stored)
			}
			verified++
		}
		return observeDisk(ctx, target, id)
	}
	if err := c.ExecuteCheckout(t.Context(), driver, q); err != nil {
		t.Fatal(err)
	}
	f.checkSteps(t, c.ID(), "succeeded", false, startDisk, endDisk, startNetwork, "volume:web:network success")
	got := f.inspectExport(t, source).Components
	if writes != 2 || verified != 2 || got["network"] != (volumeIdentity{planner.Bound, "net-1"}) {
		t.Fatalf("incomplete mount: %v", got)
	}
	if err := c.ExecuteCheckout(t.Context(), driver, q); err == nil || writes != 2 {
		t.Fatal("replayed completed checkout")
	}
	f.unchangedSync(t, q, false)
}

func TestCheckoutExecutionFinalize(t *testing.T) {
	f, q := syncFixture(t)
	id := f.replanComponents(t, "network")
	retained := map[string]volumeIdentity{"filesystem": {planner.Bound, "disk-1"}, "network": {planner.Identified, "net-1"}}
	c := f.resumeComponents(t, id, retained)
	if err := c.ExecuteCheckout(t.Context(), testDriver(), q); err != nil {
		t.Fatal(err)
	}
	if got := f.inspectExport(t, "export:"+q.Commit); got.Components["network"] != (volumeIdentity{planner.Bound, "net-1"}) {
		t.Fatal("failed to finalize the acknowledged network")
	}
	f.checkSteps(t, c.ID(), "succeeded", false, startNetwork, "volume:web:network success")
}

func TestCheckoutExecutionCancellation(t *testing.T) {
	f, q, c := checkoutExecution(t, false)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	driver := testDriver()
	driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		cancel()
		return change.Attempt().Acknowledged("disk-1"), context.Canceled
	}
	if err := c.ExecuteCheckout(ctx, driver, q); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation, got %v", err)
	}
	f.checkSteps(t, c.ID(), "failed", true, "volume:web pending")
	if got := f.inspectExport(t, "export:"+q.Commit); got.Identity != (volumeIdentity{planner.Identified, "disk-1"}) {
		t.Fatal("lost acknowledged disk after cancellation")
	}
}

func TestCheckoutExecutionRefusal(t *testing.T) {
	f, q, c := checkoutExecution(t, false)
	base := f.snapshotSync(t).contents
	driver := testDriver()
	driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		return change.Attempt().Refused(), nil
	}
	if err := c.ExecuteCheckout(t.Context(), driver, q); err == nil {
		t.Fatal("ignored refusal")
	}
	f.checkSteps(t, c.ID(), "failed", false, "volume:web pending", "volume:web failure")
	if got := f.volume(t, false).Web; got.Identity.State != "" || !bytes.Equal(base, f.snapshotSync(t).contents) {
		t.Fatal("failed to restore the previous bindings")
	}
}

func TestCheckoutExecutionLateEdit(t *testing.T) {
	f, q, c := checkoutExecution(t, false)
	driver := testDriver()
	var edited, prior []byte
	var reads int
	driver.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
		reads++
		return observeDisk(ctx, target, id)
	}
	driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		prior = f.snapshotSync(t).contents
		edited = append(bytes.Clone(prior), ' ')
		writeCheckoutFile(t, checkoutBindings, edited)
		return change.Attempt().Acknowledged("disk-1"), nil
	}
	if err := c.ExecuteCheckout(t.Context(), driver, q); err == nil || reads != 1 {
		t.Fatalf("verification ran after a failed export: %d", reads)
	}
	f.checkSteps(t, c.ID(), "failed", true, "volume:web pending")
	if got := f.volume(t, false).Web; got.Identity != (volumeIdentity{planner.Identified, "disk-1"}) || !bytes.Equal(edited, f.snapshotSync(t).contents) {
		t.Fatal("lost the acknowledged ID or overwrote an edit")
	}
	f.unchangedSync(t, q, true)
	writeCheckoutFile(t, checkoutBindings, prior)
	if err := SyncCheckoutVolume(t.Context(), f.db, q); err != nil {
		t.Fatal(err)
	}
	f.inspectExport(t, "export:"+q.Commit)
}

func TestCheckoutExecutionStopsBeforeDispatch(t *testing.T) {
	f, q, c := checkoutExecution(t, false)
	driver := testDriver()
	driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		t.Fatal("dispatched without a durable intent")
		return VolumeWrite{}, nil
	}
	driver.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
		if err := os.Mkdir(".hypervibe/"+stagedBindings, 0700); err != nil {
			t.Fatal(err)
		}
		return observeDisk(ctx, target, id)
	}
	if err := c.ExecuteCheckout(t.Context(), driver, q); err == nil {
		t.Fatal("accepted a failed export")
	}
	f.checkSteps(t, c.ID(), "failed", true, "volume:web pending")
}

func TestCheckoutExecutionChangedLocal(t *testing.T) {
	f, q, c := checkoutExecution(t, false)
	driver := testDriver()
	driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		f.changeBindings(t, "json_set(platform_bindings,'$.privateKey','local-only')")
		return change.Attempt().Acknowledged("disk-1"), nil
	}
	if err := c.ExecuteCheckout(t.Context(), driver, q); err == nil {
		t.Fatal("continued past a concurrent change")
	}
	f.checkSteps(t, c.ID(), "failed", true, "volume:web pending")
	if got := f.volume(t, false).Web; got.Identity != (volumeIdentity{planner.Identified, "disk-1"}) {
		t.Fatal("unrelated local edit lost the returned identity")
	}
	if err := SyncCheckoutVolume(t.Context(), f.db, q); err != nil {
		t.Fatal(err)
	}
	f.inspectExport(t, "export:"+q.Commit)
	if bytes.Contains(f.snapshotSync(t).contents, []byte("local-only")) {
		t.Fatal("copied private settings")
	}
}

func interruptedDiskExport(t *testing.T) (*applyFixture, CheckoutVolume, []byte) {
	t.Helper()
	f, q, c := checkoutExecution(t, true)
	driver := testDriver()
	var before []byte
	var writes int
	driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		writes++
		return change.Attempt().Acknowledged("disk-1"), nil
	}
	driver.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
		if id != "" {
			before = f.snapshotSync(t).contents
			if _, err := f.db.Exec(`CREATE TRIGGER interrupt BEFORE UPDATE ON environment_binding_sources
				WHEN NEW.source_commit='export:` + q.Commit + `' BEGIN SELECT RAISE(ABORT,'interrupted'); END`); err != nil {
				t.Fatal(err)
			}
		}
		return observeDisk(ctx, target, id)
	}
	if err := c.ExecuteCheckout(t.Context(), driver, q); err == nil || writes != 1 {
		t.Fatal("advanced past an unrecorded export")
	}
	f.checkSteps(t, c.ID(), "failed", true, startDisk)
	f.inspectExport(t, "export:pending:"+q.Commit)
	if _, err := f.db.Exec("DROP TRIGGER interrupt"); err != nil {
		t.Fatal(err)
	}
	return f, q, before
}

func TestCheckoutExecutionFailedPromotion(t *testing.T) {
	f, q, _ := interruptedDiskExport(t)
	if err := SyncCheckoutVolume(t.Context(), f.db, q); err != nil {
		t.Fatal(err)
	}
	f.inspectExport(t, "export:"+q.Commit)
	if next := f.replanComponents(t, "network"); next == "" {
		t.Fatal("missing remaining component")
	}
}

func TestCheckoutExecutionUnknown(t *testing.T) {
	f, q, c := checkoutExecution(t, false)
	driver := testDriver()
	driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		return VolumeWrite{}, context.DeadlineExceeded
	}
	if err := c.ExecuteCheckout(t.Context(), driver, q); err == nil {
		t.Fatal("accepted unknown write")
	}
	if got := f.inspectExport(t, "export:"+q.Commit); got.Identity != (volumeIdentity{State: planner.Creating}) || f.volume(t, false).Next != "blocked" {
		t.Fatal("lost unresolved intent")
	}
	f.checkSteps(t, c.ID(), "failed", true, "volume:web pending")
}

func TestCheckoutExecutionScope(t *testing.T) {
	for _, name := range []string{"account", "pin", "publication missing", "publication failed", "local source", "claimed component", "pricing", "owner lost"} {
		t.Run(name, func(t *testing.T) {
			f, q, c := checkoutExecution(t, true)
			driver := testDriver()
			driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
				t.Fatal("dispatched an unauthorized checkout write")
				return VolumeWrite{}, nil
			}
			switch name {
			case "account":
				q.AccountID = "other"
			case "pin":
				q.Commit = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
			case "publication missing":
				q.PublishedHead = nil
			case "publication failed":
				q.PublishedHead = func(context.Context, string) (string, error) { return q.Commit, context.DeadlineExceeded }
			case "local source":
				f.changeBindings(t, "json_set(platform_bindings,'$.otherResource','new-id')")
			case "claimed component":
				q.Components = q.Components[:1]
			case "pricing":
				q.Components[1].Billable = new(false)
			case "owner lost":
				driver.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
					if _, err := f.db.Exec("UPDATE runs SET status='failed' WHERE id=?", c.ID()); err != nil {
						t.Fatal(err)
					}
					return observeDisk(ctx, target, id)
				}
			}
			base := f.snapshotSync(t).contents
			if err := c.ExecuteCheckout(t.Context(), driver, q); err == nil {
				t.Fatal("accepted a mismatched checkout")
			}
			if !bytes.Equal(f.snapshotSync(t).contents, base) || f.volume(t, false).Web.Identity.State != "" {
				t.Fatal("changed unowned bindings")
			}
		})
	}
}

func TestCheckoutExecutionLostDuringPublication(t *testing.T) {
	f, q, c := checkoutExecution(t, true)
	published := q.PublishedHead
	q.PublishedHead = func(ctx context.Context, repository string) (string, error) {
		if _, err := f.db.ExecContext(ctx, "UPDATE runs SET status='failed', completed_at=?, error=? WHERE id=?", applyTime(), interruptedApply, c.ID()); err != nil {
			t.Fatal(err)
		}
		return published(ctx, repository)
	}
	d := testDriver()
	d.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		t.Fatal("dispatched after losing the run during publication lookup")
		return VolumeWrite{}, nil
	}
	if err := c.ExecuteCheckout(t.Context(), d, q); err == nil {
		t.Fatal("continued without the original owner")
	}
	// A superseded worker cannot settle the new owner's pending receipt.
	f.checkSteps(t, c.ID(), "failed", true, startDisk)
	if got := f.inspectExport(t, "export:"+q.Commit); got.Components["filesystem"].State != planner.Creating {
		t.Fatal("changed the intent after losing the claim")
	}
}

func TestCheckoutExecutionProtectsUnresolvedWrite(t *testing.T) {
	f, q, c := checkoutExecution(t, false)
	driver := testDriver()
	driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		return VolumeWrite{}, context.DeadlineExceeded
	}
	if err := c.ExecuteCheckout(t.Context(), driver, q); err == nil {
		t.Fatal("unexpected write success")
	}
	// A second profile can hold the same source but no evidence about
	// the first writer's unresolved create. A pending marker is not proof
	// that the operation was refused.
	f.changeBindings(t, "json_remove(platform_bindings,'$.serviceVolumes')")
	if _, err := f.db.Exec("INSERT INTO environment_binding_sources(environment_id,source_commit) VALUES(?,?)", f.EnvironmentID, "export:pending:"+q.Commit); err != nil {
		t.Fatal(err)
	}
	f.unchangedSync(t, q, true)
}

func TestCheckoutExecutionDisplacedIdentity(t *testing.T) {
	f, q, before := interruptedDiskExport(t)
	path := ".hypervibe/" + stagedBindings
	other := bytes.Replace(before, []byte("disk-1"), []byte("disk-2"), 1)
	if bytes.Equal(before, other) {
		t.Fatal("missing acknowledged ID")
	}
	writeCheckoutFile(t, path, other)
	f.unchangedSync(t, q, true)
	writeCheckoutFile(t, path, before)
	if err := SyncCheckoutVolume(t.Context(), f.db, q); err != nil {
		t.Fatal(err)
	}
	f.inspectExport(t, "export:"+q.Commit)
}

func TestCheckoutExecutionPreflightSize(t *testing.T) {
	f, q, c := checkoutExecution(t, false)
	base := f.snapshotSync(t).contents
	full := append(bytes.Clone(base), bytes.Repeat([]byte(" "), (1<<20)-len(base))...)
	writeCheckoutFile(t, checkoutBindings, full)
	checkoutGit(t, ".", "add", "--", checkoutBindings)
	checkoutGit(t, ".", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Full checkout")
	q.Commit = fastForwardCheckout(t, filepath.Join(f.dir, "source"), ".")
	driver := testDriver()
	driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		t.Fatal("released oversized intent")
		return VolumeWrite{}, nil
	}
	if err := c.ExecuteCheckout(t.Context(), driver, q); err == nil {
		t.Fatal("expected oversized export to stop")
	}
	if !bytes.Equal(f.snapshotSync(t).contents, full) || f.volume(t, false).Web.Identity.State != "" {
		t.Fatal("recorded a write that cannot be exported")
	}
	f.checkSteps(t, c.ID(), "failed", false)
}

func TestCheckoutExecutionUnrelatedIntent(t *testing.T) {
	f, s := preparedVolume(t)
	m := retainedMount{Provider: s.original.Provider, Target: s.original.Target, Identity: volumeIdentity{State: "staged"}, Components: map[string]volumeIdentity{
		"filesystem": {planner.Bound, "disk-1"}, "network": {planner.Bound, "net-1"}, "attachment": {State: planner.Creating},
	}}
	raw, err := s.render(m)
	if err != nil {
		t.Fatal(err)
	}
	writeCheckoutFile(t, checkoutBindings, raw)
	f.unchangedSync(t, s.scope, true)
	writeCheckoutFile(t, checkoutBindings, s.output)
	path := ".hypervibe/" + stagedBindings
	writeCheckoutFile(t, path, raw)
	f.unchangedSync(t, s.scope, true)
	if !s.matchesFile(stagedBindings, raw) {
		t.Fatal("discarded an unresolved attachment")
	}
}

func TestCheckoutExecutionOtherEnvironment(t *testing.T) {
	f, q, c := checkoutExecution(t, false)
	driver := testDriver()
	var other struct{ Reason, ID string }
	driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		f.typescript(t, map[string]string{"operation": "reserve", "id": f.Independent}, &other)
		if other.Reason != "reserved" {
			t.Fatalf("other environment: %+v", other)
		}
		return change.Attempt().Acknowledged("disk-1"), nil
	}
	if err := c.ExecuteCheckout(t.Context(), driver, q); err == nil {
		t.Fatal("continued during another apply")
	}
	if got := f.volume(t, false).Web; got.Identity != (volumeIdentity{planner.Identified, "disk-1"}) {
		t.Fatal("another environment lost the returned ID")
	}
	f.checkSteps(t, c.ID(), "failed", true, "volume:web pending")
	f.unchangedSync(t, q, true)
	var saved struct {
		Status   string
		Receipts []struct{}
	}
	f.typescript(t, map[string]string{"operation": "inspect", "id": other.ID}, &saved)
	if err := f.db.Close(); err != nil {
		t.Fatal(err)
	}
	run, err := NewReader().Run(t.Context(), RunQuery{Project: q.Project, Environment: "other", RunID: other.ID})
	if err != nil || run == nil || run.Status != "running" || run.Interrupted || len(run.Receipts) != 0 || saved.Status != "running" || len(saved.Receipts) != 0 {
		t.Fatalf("other environment changed: %+v %+v %v", run, saved, err)
	}
}
