//go:build integration && (linux || darwin)

package state

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

const checkoutBindings = ".hypervibe/bindings.json"

func syncFixture(t *testing.T) (*applyFixture, CheckoutVolume) {
	t.Helper()
	f, q := stagedCheckout(t)
	t.Setenv("HYPERVIBE_DATA_DIR", f.dir)
	f.db = f.open(t)
	return f, q
}

func (f *applyFixture) changeBindings(t *testing.T, expression string) {
	t.Helper()
	if _, err := f.db.Exec("UPDATE environments SET platform_bindings="+expression+" WHERE id=?", f.EnvironmentID); err != nil {
		t.Fatal(err)
	}
}

func (f *applyFixture) inspectExport(t *testing.T, source string) retainedMount {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		Source string
		Web    retainedMount
	}
	f.typescript(t, map[string]string{"operation": "inspectExport", "id": f.First, "checkout": dir}, &got)
	if got.Source != source {
		t.Fatalf("source %q, want %q", got.Source, source)
	}
	return got.Web
}

type syncSnapshot struct {
	writes   int
	file     os.FileInfo
	contents []byte
}

func (f *applyFixture) snapshotSync(t *testing.T) syncSnapshot {
	t.Helper()
	var s syncSnapshot
	if err := f.db.QueryRow("SELECT total_changes()").Scan(&s.writes); err != nil {
		t.Fatal(err)
	}
	var err error
	if s.file, err = os.Stat(checkoutBindings); err != nil {
		t.Fatal(err)
	}
	if s.contents, err = os.ReadFile(checkoutBindings); err != nil {
		t.Fatal(err)
	}
	return s
}

func (f *applyFixture) unchangedSync(t *testing.T, q CheckoutVolume, reject bool) {
	t.Helper()
	before := f.snapshotSync(t)
	err := SyncCheckoutVolume(t.Context(), f.db, q)
	if (err != nil) != reject {
		t.Fatalf("expected rejection %v, got %v", reject, err)
	}
	if err != nil && strings.Contains(err.Error(), "private-marker") {
		t.Fatal("private marker in failure")
	}
	after := f.snapshotSync(t)
	if before.writes != after.writes || !os.SameFile(before.file, after.file) || !bytes.Equal(before.contents, after.contents) {
		t.Fatal("unexpected writes to SQLite or the checkout")
	}
}

func TestVolumeSyncMerge(t *testing.T) {
	f, q := syncFixture(t)
	f.changeBindings(t, `json_set(json_remove(platform_bindings,'$.serviceVolumes.web.components.filesystem'),
		'$.serviceVolumes.web.components.network.state','bound',
		'$.serviceVolumes.web.components.attachment',json('{"state":"identified","externalId":"link-1"}'),
		'$.apiToken','private-marker','$.services.web.apiToken','private-marker',
		'$.runtimeRollouts',json_object('local',hex(zeroblob(524288))),
		'$.nested',json('{"access":{"password":"private-marker"}}'))`)
	if err := SyncCheckoutVolume(t.Context(), f.db, q); err != nil {
		t.Fatal(err)
	}
	var kept bool
	if err := f.db.QueryRow(`SELECT json_extract(platform_bindings,'$.apiToken')='private-marker'
		AND json_extract(platform_bindings,'$.services.web.apiToken')='private-marker'
		AND json_extract(platform_bindings,'$.nested.access.password')='private-marker'
		AND length(json_extract(platform_bindings,'$.runtimeRollouts.local'))=1048576
		AND json_extract(platform_bindings,'$.unrelated.keep')=1 FROM environments WHERE id=?`, f.EnvironmentID).Scan(&kept); err != nil || !kept {
		t.Fatalf("local fields lost: %v", err)
	}
	out := f.snapshotSync(t).contents
	if bytes.Contains(out, []byte("private-marker")) || !bytes.Contains(out, []byte(`"untouched": 1`)) {
		t.Fatal("export included private state or dropped another field")
	}
	f.inspectExport(t, "export:"+q.Commit)
	f.unchangedSync(t, q, false)
	checkoutGit(t, ".", "add", "--", checkoutBindings)
	checkoutGit(t, ".", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Save export")
	q.Commit = checkoutGit(t, ".", "rev-parse", "HEAD")
	f.unchangedSync(t, q, false)
	if err := f.db.Close(); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HYPERVIBE_DATA_DIR", t.TempDir())
	checkoutDecisions(t, q, "filesystem=disk-1 noop", "network=net-1 noop", "attachment=link-1 finalize")
}

func TestVolumeSyncImport(t *testing.T) {
	f, q := syncFixture(t)
	f.changeBindings(t, "json_remove(platform_bindings,'$.serviceVolumes')")
	before := f.snapshotSync(t)
	if err := SyncCheckoutVolume(t.Context(), f.db, q); err != nil {
		t.Fatal(err)
	}
	if after := f.snapshotSync(t); !os.SameFile(before.file, after.file) || !bytes.Equal(before.contents, after.contents) {
		t.Fatal("import rewrote the checkout")
	}
	got := f.inspectExport(t, q.Commit)
	if got.Components["network"] != (volumeIdentity{State: planner.Identified, ID: "net-1"}) {
		t.Fatal("lost the network recovery ID")
	}
	f.unchangedSync(t, q, false)
}

func TestVolumeSyncDisk(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	claim := f.executionClaim(t, f.First, "")
	driver := testDriver()
	driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		return change.Attempt().Acknowledged("disk-1"), context.DeadlineExceeded
	}
	if err := claim.Execute(t.Context(), driver); err == nil {
		t.Fatal("expected an interrupted write")
	}
	if err := f.db.Close(); err != nil {
		t.Fatal(err)
	}
	q := exportCheckout(t, f, false)
	t.Setenv("HYPERVIBE_DATA_DIR", f.dir)
	f.db = f.open(t)
	f.changeBindings(t, "json_set(platform_bindings,'$.serviceVolumes.web.state','bound')")
	if err := SyncCheckoutVolume(t.Context(), f.db, q); err != nil {
		t.Fatal(err)
	}
	if got := f.inspectExport(t, "export:"+q.Commit); got.Identity != (volumeIdentity{State: planner.Bound, ID: "disk-1"}) {
		t.Fatalf("wrong disk: %v", got)
	}
	f.unchangedSync(t, q, false)
}

const bindNetwork = "json_set(platform_bindings,'$.serviceVolumes.web.components.network.state','bound')"

func TestVolumeSyncAfterRename(t *testing.T) {
	f, q := syncFixture(t)
	f.changeBindings(t, bindNetwork)
	if _, err := f.db.Exec(`CREATE TRIGGER interrupt BEFORE UPDATE ON environment_binding_sources
		WHEN NEW.source_commit = 'export:` + q.Commit + `' BEGIN SELECT RAISE(ABORT,'interrupted'); END`); err != nil {
		t.Fatal(err)
	}
	if err := SyncCheckoutVolume(t.Context(), f.db, q); err == nil {
		t.Fatal("reported completion before saving the export marker")
	}
	f.inspectExport(t, "export:pending:"+q.Commit)
	if _, err := f.db.Exec("DROP TRIGGER interrupt"); err != nil {
		t.Fatal(err)
	}
	before := f.snapshotSync(t)
	if err := SyncCheckoutVolume(t.Context(), f.db, q); err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(before.file, f.snapshotSync(t).file) {
		t.Fatal("retry replaced an already written file")
	}
	f.inspectExport(t, "export:"+q.Commit)
	f.unchangedSync(t, q, false)
}

func preparedVolume(t *testing.T) (*applyFixture, *volumeSync) {
	t.Helper()
	f, q := syncFixture(t)
	f.changeBindings(t, bindNetwork)
	dir, err := checkoutDirectory()
	if err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { root.Close() })
	folder, err := root.Open(".")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { folder.Close() })
	s := volumeSync{dir: dir, root: root, folder: folder, scope: q, reader: NewReader()}
	if err := s.prepare(t.Context(), f.db); err != nil {
		t.Fatal(err)
	}
	var source string
	if err := f.db.QueryRow("SELECT source_commit FROM environment_binding_sources WHERE environment_id=?", f.EnvironmentID).Scan(&source); err != nil || source != "export:pending:"+q.Commit {
		t.Fatalf("missing pending marker: %q %v", source, err)
	}
	if !bytes.Equal(f.snapshotSync(t).contents, s.base) {
		t.Fatal("early file replacement")
	}
	return f, &s
}

func TestVolumeSyncExchange(t *testing.T) {
	f, s := preparedVolume(t)
	writeCheckoutFile(t, filepath.Join(s.dir, stagedBindings), s.output)
	if err := s.checkFiles(t.Context(), s.base); err != nil {
		t.Fatal(err)
	}
	// Another writer saves after the final read and before replacement.
	edit := bytes.Replace(s.base, []byte(`"keep": true`), []byte(`"keep": false`), 1)
	if bytes.Equal(edit, s.base) {
		t.Fatal("missing fixture metadata")
	}
	writeCheckoutFile(t, checkoutBindings, edit)
	if err := s.install(); err == nil || !bytes.Equal(f.snapshotSync(t).contents, edit) {
		t.Fatal("lost a concurrent edit during replacement")
	}
	f.unchangedSync(t, s.scope, true)
	writeCheckoutFile(t, checkoutBindings, s.base)
	if err := SyncCheckoutVolume(t.Context(), f.db, s.scope); err != nil {
		t.Fatal(err)
	}
	f.inspectExport(t, "export:"+s.scope.Commit)
}

func TestVolumeSyncDisplaced(t *testing.T) {
	f, s := preparedVolume(t)
	path := filepath.Join(s.dir, stagedBindings)
	writeCheckoutFile(t, path, s.output)
	if err := exchangeBindings(s.folder); err != nil {
		t.Fatal(err)
	}
	// A process exit before checking the displaced file must not let
	// a retry report completion and discard another writer's changes.
	edit := append(bytes.Clone(s.base), ' ')
	writeCheckoutFile(t, path, edit)
	f.unchangedSync(t, s.scope, true)
	if !s.matchesFile(stagedBindings, edit) {
		t.Fatal("discarded unknown displaced bindings")
	}
	f.inspectExport(t, "export:pending:"+s.scope.Commit)
	writeCheckoutFile(t, path, s.base)
	if err := SyncCheckoutVolume(t.Context(), f.db, s.scope); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("did not retire verified displaced file")
	}
	f.inspectExport(t, "export:"+s.scope.Commit)
}

func TestVolumeSyncBeforeRename(t *testing.T) {
	f, s := preparedVolume(t)
	q := s.scope
	dirty := append(bytes.Clone(s.base), ' ')
	writeCheckoutFile(t, checkoutBindings, dirty)
	if err := s.export(t.Context(), f.db); err == nil || !bytes.Equal(dirty, f.snapshotSync(t).contents) {
		t.Fatal("overwrote a late checkout edit")
	}
	f.unchangedSync(t, q, true)
	writeCheckoutFile(t, checkoutBindings, s.base)
	if err := SyncCheckoutVolume(t.Context(), f.db, q); err != nil {
		t.Fatal(err)
	}
	f.inspectExport(t, "export:"+q.Commit)
	if err := s.export(t.Context(), f.db); err == nil {
		t.Fatal("late attempt reclaimed a completed export")
	}
	f.changeBindings(t, "json_set(platform_bindings,'$.serviceVolumes.web.components.network.externalId','other')")
	if err := s.export(t.Context(), f.db); err == nil {
		t.Fatal("stale writer ignored a changed local ID")
	}
}

func TestVolumeSyncDirtyIndex(t *testing.T) {
	f, q := syncFixture(t)
	f.changeBindings(t, bindNetwork)
	base := f.snapshotSync(t).contents
	writeCheckoutFile(t, checkoutBindings, append(bytes.Clone(base), ' '))
	checkoutGit(t, ".", "add", "--", checkoutBindings)
	writeCheckoutFile(t, checkoutBindings, base)
	f.unchangedSync(t, q, true)
}

func TestVolumeSyncOwnership(t *testing.T) {
	f, q := syncFixture(t)
	f.changeBindings(t, bindNetwork)
	f.unchangedSync(t, CheckoutVolume{}, true)
	other := q
	other.AccountID = "other"
	f.unchangedSync(t, other, true)
	other = q
	other.Components = q.Components[:1]
	f.unchangedSync(t, other, true)
	t.Run("profile", func(t *testing.T) {
		t.Setenv("HYPERVIBE_DATA_DIR", t.TempDir())
		f.unchangedSync(t, q, true)
	})
	t.Run("locked", func(t *testing.T) {
		dir, err := os.Open(".hypervibe")
		if err != nil {
			t.Fatal(err)
		}
		defer dir.Close()
		if err := lockCheckout(dir); err != nil {
			t.Fatal(err)
		}
		f.unchangedSync(t, q, true)
	})
	var active struct{ Reason string }
	f.typescript(t, map[string]string{"operation": "reserve", "id": f.First}, &active)
	if active.Reason != "reserved" {
		t.Fatalf("apply reservation: %s", active.Reason)
	}
	f.unchangedSync(t, q, true)
}

func TestVolumeSyncConflicts(t *testing.T) {
	f, q := syncFixture(t)
	f.changeBindings(t, bindNetwork)
	var original string
	if err := f.db.QueryRow("SELECT platform_bindings FROM environments WHERE id=?", f.EnvironmentID).Scan(&original); err != nil {
		t.Fatal(err)
	}
	for name, edit := range map[string]string{
		"other public resource": "json_set(platform_bindings,'$.unrelated.keep',0)",
		"other native ID":       "json_set(platform_bindings,'$.serviceVolumes.web.components.network.externalId','net-2')",
		"private ID":            `json_set(platform_bindings,'$.serviceVolumes.web.components.attachment',json('{"state":"identified","externalId":"ghp_private-marker"}'))`,
		"uncertain create":      `json_set(platform_bindings,'$.serviceVolumes.web.components.network',json('{"state":"creating"}'))`,
		"corrupt local state":   "'{broken'",
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := f.db.Exec("UPDATE environments SET platform_bindings=? WHERE id=?", original, f.EnvironmentID); err != nil {
				t.Fatal(err)
			}
			f.changeBindings(t, edit)
			f.unchangedSync(t, q, true)
		})
	}
	if _, err := f.db.Exec("UPDATE environments SET platform_bindings=? WHERE id=?", original, f.EnvironmentID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec("INSERT INTO environment_binding_sources(environment_id,source_commit) VALUES (?,?)", f.EnvironmentID, "export:pending:"+strings.Repeat("a", 40)); err != nil {
		t.Fatal(err)
	}
	f.unchangedSync(t, q, true)
}

func TestVolumeSyncFirstExport(t *testing.T) {
	f, q := syncFixture(t)
	// An unstamped v1 checkout from before this disk was provisioned.
	const legacy = `{"version":1,"project":"test-app","environments":{"staging":{"platformBindings":{
		"provider":"fixture","environmentId":"staging","projectId":"native-project",
		"services":{"web":{"untouched":1,"serviceId":"service-1"}},"unrelated": { "keep" : true }
	}}}}`
	writeCheckoutFile(t, checkoutBindings, []byte(legacy))
	checkoutGit(t, ".", "add", "--", checkoutBindings)
	checkoutGit(t, ".", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Original v1 bindings")
	q.Commit = checkoutGit(t, ".", "rev-parse", "HEAD")
	if err := SyncCheckoutVolume(t.Context(), f.db, q); err != nil {
		t.Fatal(err)
	}
	f.inspectExport(t, "export:"+q.Commit)
	if !bytes.Contains(f.snapshotSync(t).contents, []byte(`"unrelated": { "keep" : true }`)) {
		t.Fatal("reformatted unrelated metadata")
	}
	f.unchangedSync(t, q, false)
}
