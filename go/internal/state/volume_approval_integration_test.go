//go:build integration

package state

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

func newBrowserFixture(t *testing.T, kind string) *applyFixture {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HYPERVIBE_DATA_DIR", dir)
	f := &applyFixture{dir: dir}
	f.typescript(t, map[string]string{"operation": "seed", "review": kind}, f)
	t.Chdir(dir)
	return f
}

// Raw snapshots and SQLite writers must not share open file descriptors.
func (f *applyFixture) reviewed(t *testing.T, id string) (planner.VolumePlan, planner.ReviewScope, []string) {
	t.Helper()
	f.db = f.open(t)
	plan, scope, confirmed := f.reviewPlan(t, id)
	if err := f.db.Close(); err != nil {
		t.Fatal(err)
	}
	return plan, scope, confirmed
}

func (f *applyFixture) edit(t *testing.T, file, stmt string, args ...any) {
	t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(f.dir, file))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(stmt, args...); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
}

func rejectReview(t *testing.T, plan planner.VolumePlan, scope planner.ReviewScope) {
	t.Helper()
	approved, err := plan.CheckApproval(t.Context(), scope, NewReader().ReadVolumeApproval)
	if _, ok := approved.ReservationScope(); err == nil || len(approved.Changes()) != 0 || ok {
		t.Fatalf("unexpected volume authority: %v", err)
	}
}

func TestVolumeApprovalFromBrowser(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	reader := NewReader()
	for _, id := range []string{f.First, f.Staged} {
		plan, scope, confirmed := f.reviewed(t, id)
		saved, ids, err := reader.ReadVolumeApproval(t.Context(), scope)
		if err != nil || !slices.Equal(ids, confirmed) || !slices.Equal(saved.Confirmations(), confirmed) {
			t.Fatalf("saved confirmations %v, want %v: %v", ids, confirmed, err)
		}
		approved, err := plan.CheckApproval(t.Context(), scope, reader.ReadVolumeApproval)
		if err != nil || len(approved.Changes()) != len(confirmed) {
			t.Fatalf("approval: %v", err)
		}
		db := f.open(t)
		claim := claimApply(t, db, approved)
		if err := claim.Abort(t.Context()); err != nil {
			t.Fatal(err)
		}
		if again, err := ReserveVolumeApply(t.Context(), db, approved); err == nil || again.ID() != "" {
			t.Fatal("cached consent authorized a second attempt")
		}
		if err := db.Close(); err != nil {
			t.Fatal(err)
		}
		// Even a confirmed stop before the first step retires browser consent.
		rejectReview(t, plan, scope)
	}
}

func TestVolumeApprovalBindsCompletePlan(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	plan, scope, _ := f.reviewed(t, f.First)
	for name, edit := range map[string]func(*planner.ReviewScope){
		"account":     func(s *planner.ReviewScope) { s.AccountID = "other" },
		"project":     func(s *planner.ReviewScope) { s.ProjectID = "other" },
		"environment": func(s *planner.ReviewScope) { s.EnvironmentID = f.Other },
		"fingerprint": func(s *planner.ReviewScope) { s.StateRevision = "other" },
		"revision":    func(s *planner.ReviewScope) { s.SpecRevision++ },
		"bytes":       func(s *planner.ReviewScope) { s.SavedPlanHash[0] ^= 1 },
	} {
		t.Run(name, func(t *testing.T) { changed := scope; edit(&changed); rejectReview(t, plan, changed) })
	}
	// The second plan has the same native actions but no approval.
	unapproved, second, _ := f.reviewed(t, f.Second)
	rejectReview(t, unapproved, second)
	changed := planner.PlanVolume(t.Context(), "web", planner.VolumeTarget{Provider: "fixture", ProjectID: "native-project",
		EnvironmentID: "staging", ServiceID: "other", MountPath: "/data"}, planner.VolumeBinding{State: planner.Unbound},
		func(_ context.Context, target planner.VolumeTarget, _ string) (planner.VolumeObservation, error) {
			return target.Absent(), nil
		})
	rejectReview(t, changed, scope)
	// Recompute the exact byte hash so only the browser digest can catch
	// this change outside the public action summary.
	f.edit(t, "hypervibe.db", "UPDATE runs SET plan = json_set(plan, '$.warnings[0]', 'changed') WHERE id = ?", f.First)
	plan, scope, _ = f.reviewed(t, f.First)
	rejectReview(t, plan, scope)
}

func TestVolumeApprovalRequiresAccountEvidence(t *testing.T) {
	f := newBrowserFixture(t, "unscoped")
	plan, scope, _ := f.reviewed(t, f.First)
	rejectReview(t, plan, scope)
}

func TestVolumeApprovalRechecksJournalAtReservation(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	plan, scope, _ := f.reviewed(t, f.First)
	approved, err := plan.CheckApproval(t.Context(), scope, NewReader().ReadVolumeApproval)
	if err != nil {
		t.Fatal(err)
	}
	f.edit(t, "local-reviews.sqlite", "UPDATE approvals SET ownerId='different-project' WHERE planId=?", f.First)
	rejectReview(t, plan, scope)
	if claim, err := ReserveVolumeApply(t.Context(), f.open(t), approved); err == nil || claim.ID() != "" {
		t.Fatal("changed approval authorized work")
	}
}

func TestVolumeApprovalReadsPrivateFilesOnly(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	plan, scope, _ := f.reviewed(t, f.First)
	path := filepath.Join(f.dir, "local-reviews.sqlite")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	approved, err := plan.CheckApproval(t.Context(), scope, NewReader().ReadVolumeApproval)
	if err != nil {
		t.Fatal(err)
	}
	after, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatal("approval journal changed")
	}
	if err := os.Rename(path, path+".saved"); err != nil {
		t.Fatal(err)
	}
	rejectReview(t, plan, scope)
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatal("created missing journal")
	}
	db := f.open(t)
	if claim, err := ReserveVolumeApply(t.Context(), db, approved); err == nil || claim.ID() != "" {
		t.Fatal("cached approval survived a missing journal")
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(path+".saved", path); err != nil {
		t.Fatal(err)
	}
	rejectReview(t, plan, scope)
}

func TestVolumeApprovalRejectsCopiedPlanInAnotherProfile(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	plan, scope, _ := f.reviewed(t, f.First)
	approved, err := plan.CheckApproval(t.Context(), scope, NewReader().ReadVolumeApproval)
	if err != nil {
		t.Fatal(err)
	}
	other := applyFixture{dir: t.TempDir()}
	raw, err := os.ReadFile(filepath.Join(f.dir, "hypervibe.db"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(other.dir, "hypervibe.db"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	db := other.open(t)
	if claim, err := ReserveVolumeApply(t.Context(), db, approved); err == nil || claim.ID() != "" {
		t.Fatal("browser consent escaped to another profile")
	}
	var count int
	if err := db.QueryRow("SELECT COUNT(*) FROM runs WHERE type='apply'").Scan(&count); err != nil || count != 0 {
		t.Fatalf("expected zero attempts in the other profile: %v", err)
	}
}

func TestVolumeApprovalRejectsUnsettledJournal(t *testing.T) {
	for _, suffix := range []string{"-journal", "-wal", "-shm"} {
		t.Run(suffix, func(t *testing.T) {
			f := newBrowserFixture(t, "scoped")
			plan, scope, _ := f.reviewed(t, f.First)
			if err := os.WriteFile(filepath.Join(f.dir, "local-reviews.sqlite"+suffix), []byte("unsettled"), 0600); err != nil {
				t.Fatal(err)
			}
			rejectReview(t, plan, scope)
		})
	}
}

func TestVolumeApprovalFinalizesOnlyAcknowledgedIdentity(t *testing.T) {
	f := newBrowserFixture(t, "finalize")
	_, scope, _ := f.reviewed(t, f.First)
	target := planner.VolumeTarget{Provider: "fixture", ProjectID: "native-project", EnvironmentID: "staging", ServiceID: "service-1", MountPath: "/data"}
	current := func(id string) planner.VolumePlan {
		return planner.PlanVolume(t.Context(), "web", target, planner.VolumeBinding{State: planner.Identified, Target: target, ExternalID: id},
			func(_ context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
				return target.Present(id, planner.VolumeStatus{PendingDeletion: new(false)}), nil
			})
	}
	rejectReview(t, current("another-disk"), scope)
	approved, err := current("disk-1").CheckApproval(t.Context(), scope, NewReader().ReadVolumeApproval)
	if err != nil {
		t.Fatal(err)
	}
	claim := claimApply(t, f.open(t), approved)
	step := beginStep(t, claim)
	action := step.action
	if action.Operation != planner.FinalizeVolume || action.ExternalID != "disk-1" || action.Billable {
		t.Fatal("approval changed the retained identity or authorized a billable create")
	}
	finishLast(t, step, applySucceeded)
}

func TestVolumeApprovalRechecksBeforeAction(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	plan, scope, _ := f.reviewed(t, f.Staged)
	approved, err := plan.CheckApproval(t.Context(), scope, NewReader().ReadVolumeApproval)
	if err != nil {
		t.Fatal(err)
	}
	claim := claimApply(t, f.open(t), approved)
	next := finishDisk(t, beginStep(t, claim))
	f.edit(t, "local-reviews.sqlite", "UPDATE approvals SET digest=displayDigest WHERE planId=?", f.Staged)
	if step, err := next.begin(t.Context(), nil); err == nil || step.action.ID != "" {
		t.Fatal("display digest authorized the next action")
	}
	if err := next.Abort(t.Context()); err != nil {
		t.Fatal(err)
	}
	f.checkSteps(t, claim.ID(), "pending", false, startDisk, endDisk)
}

func TestVolumeApprovalRejectsStaleHistory(t *testing.T) {
	for name, change := range map[string]struct{ file, stmt string }{
		"missing project":        {"hypervibe.db", "DELETE FROM projects WHERE id=(SELECT project_id FROM runs WHERE id=?)"},
		"old plan":               {"hypervibe.db", "UPDATE runs SET created_at='2000-01-01T00:00:00.000Z' WHERE id=?"},
		"future approval":        {"local-reviews.sqlite", "UPDATE approvals SET approvedAt='2999-01-01T00:00:00.000Z' WHERE planId=?"},
		"approval predates plan": {"local-reviews.sqlite", "UPDATE approvals SET approvedAt='2000-01-01T00:00:00.000Z' WHERE planId=?"},
		"stale environment":      {"hypervibe.db", "UPDATE environments SET name='elsewhere' WHERE id=(SELECT environment_id FROM runs WHERE id=?)"},
		"cancelled plan":         {"hypervibe.db", "UPDATE runs SET status='cancelled' WHERE id=?"},
		"duplicate action":       {"hypervibe.db", "UPDATE runs SET plan=json_set(plan,'$.actions[1]',plan -> '$.actions[0]') WHERE id=?"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newBrowserFixture(t, "scoped")
			f.edit(t, change.file, change.stmt, f.Staged)
			plan, scope, _ := f.reviewed(t, f.Staged)
			rejectReview(t, plan, scope)
		})
	}
}

func TestVolumeApprovalRejectsRedactedConfirmation(t *testing.T) {
	f := newBrowserFixture(t, "redacted")
	_, scope, _ := f.reviewed(t, f.First)
	plan := planner.PlanVolume(t.Context(), "github_pat_example", planner.VolumeTarget{Provider: "fixture", ProjectID: "native-project",
		EnvironmentID: "staging", ServiceID: "service-1", MountPath: "/data"}, planner.VolumeBinding{State: planner.Unbound},
		func(_ context.Context, target planner.VolumeTarget, _ string) (planner.VolumeObservation, error) {
			return target.Absent(), nil
		})
	rejectReview(t, plan, scope)
}

func TestVolumeApprovalRejectsInvalidDocuments(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	f.rejectSavedChanges(t, f.Staged, map[string]string{
		"missing unmanaged identity": "json_set(plan,'$.unmanaged',json('[{}]'))",
		"nonbillable create":         "json_set(plan,'$.actions[0].billable',json('false'))",
		"null warnings":              "json_set(plan,'$.warnings',null)",
		"unknown field":              "json_set(plan,'$.actions[0].metadata.unknown',1)",
		"duplicate component":        "json_set(plan,'$.actions[1]',plan -> '$.actions[0]')",
		"extra coordinate":           "json_set(plan,'$.actions[0].metadata.target.instanceScope.region','elsewhere')",
		"unverified dependency":      "json_set(plan,'$.actions[1].dependsOn',json_array('volume:web:filesystem'))",
		"omitted dependencies":       "json_remove(plan,'$.actions[0].dependsOn')",
	})
}

func (f *applyFixture) rejectSavedChanges(t *testing.T, id string, mutations map[string]string) {
	t.Helper()
	_, scope, _ := f.reviewed(t, id)
	db := f.open(t)
	for name, mutation := range mutations {
		t.Run(name, func(t *testing.T) {
			var raw []byte
			if err := db.QueryRow("SELECT "+mutation+" FROM runs WHERE id=?", id).Scan(&raw); err != nil {
				t.Fatal(err)
			}
			changed := scope
			changed.SavedPlanHash = sha256.Sum256(raw)
			if review, err := planner.DecodeVolumeReview(changed, raw); err == nil || len(review.Confirmations()) != 0 {
				t.Fatal("decoded a proposal the browser could not confirm")
			}
		})
	}
}
