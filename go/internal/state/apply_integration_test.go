//go:build integration

package state_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/davejohnson/hypervibe/go/internal/planner"
	"github.com/davejohnson/hypervibe/go/internal/state"
)

type applyFixture struct {
	ProjectID, EnvironmentID, First, Second, Other, Independent string
	dir                                                         string
	db                                                          *sql.DB
}

func (f *applyFixture) typescript(t *testing.T, request, reply any) {
	t.Helper()
	script, err := filepath.Abs("../../../test/runtime/apply-reservation.mjs")
	if err != nil {
		t.Fatal(err)
	}
	input, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", script)
	cmd.Dir = f.dir
	cmd.Env = []string{"HOME=" + f.dir, "USERPROFILE=" + f.dir, "HYPERVIBE_DATA_DIR=" + f.dir}
	cmd.Stdin = bytes.NewReader(input)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	raw, err := cmd.Output()
	if err != nil {
		t.Fatalf("TypeScript run repository: %v\n%s", err, stderr.String())
	}
	if err := json.Unmarshal(raw, reply); err != nil {
		t.Fatalf("read synthetic run IDs: %v\n%s", err, raw)
	}
}

func newApplyFixture(t *testing.T) *applyFixture {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	f := &applyFixture{dir: dir}
	f.typescript(t, map[string]string{"operation": "seed"}, f)
	f.db = f.open(t)
	return f
}

func (f *applyFixture) open(t *testing.T) *sql.DB {
	t.Helper()
	file := url.URL{Scheme: "file", Path: filepath.Join(f.dir, "hypervibe.db")}
	db, err := sql.Open("sqlite", file.String()+"?mode=rw&_txlock=immediate&_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)&_pragma=trusted_schema(0)")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() {
		if err := db.Close(); err != nil {
			t.Error(err)
		}
	})
	return db
}

func (f *applyFixture) approved(t *testing.T, planID string) planner.ApprovedVolumePlan {
	t.Helper()
	var raw []byte
	var environmentID, name string
	if err := f.db.QueryRow("SELECT plan, environment_id, json_extract(plan, '$.environmentName') FROM runs WHERE id = ?", planID).Scan(&raw, &environmentID, &name); err != nil {
		t.Fatal(err)
	}
	scope := planner.ReviewScope{PlanID: planID, ProjectID: f.ProjectID, EnvironmentID: environmentID,
		AccountID: "account", SpecRevision: 1, StateRevision: "state-1", SavedPlanHash: sha256.Sum256(raw)}
	target := planner.VolumeTarget{Provider: "fixture", ProjectID: "native-project", EnvironmentID: name, ServiceID: "service-1", MountPath: "/data"}
	plan := planner.PlanVolume(t.Context(), "web", target, planner.VolumeBinding{State: planner.Unbound},
		func(_ context.Context, target planner.VolumeTarget, _ string) (planner.VolumeObservation, error) {
			return target.Absent(), nil
		})
	review, err := plan.Review(scope)
	if err != nil {
		t.Fatal(err)
	}
	approved, err := plan.CheckApproval(t.Context(), scope, func(context.Context, planner.ReviewScope) (planner.VolumeReview, []string, error) {
		return review, []string{"volume:web"}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return approved
}

func requireConflict(t *testing.T, db *sql.DB, approved planner.ApprovedVolumePlan, reason, id string) {
	t.Helper()
	claim, err := state.ReserveVolumeApply(t.Context(), db, approved)
	var conflict *state.ApplyConflict
	if !errors.As(err, &conflict) || conflict.Reason != reason || conflict.RunID != id || claim.ID() != "" {
		t.Fatalf("got claim %q, error %+v, want %s for %s", claim.ID(), err, reason, id)
	}
}

func claimApply(t *testing.T, db *sql.DB, approved planner.ApprovedVolumePlan) state.ApplyClaim {
	t.Helper()
	claim, err := state.ReserveVolumeApply(t.Context(), db, approved)
	if err != nil || claim.ID() == "" {
		t.Fatalf("expected one apply claim: %v", err)
	}
	return claim
}

func TestApplyReservationAcrossRuntimes(t *testing.T) {
	f := newApplyFixture(t)
	first, second := f.approved(t, f.First), f.approved(t, f.Second)
	claim := claimApply(t, f.db, first)
	verify := func(reason string) {
		t.Helper()
		var got struct{ Reason, ID string }
		f.typescript(t, map[string]any{"operation": "reserve", "id": f.First}, &got)
		if got.Reason != reason || got.ID != claim.ID() {
			t.Fatalf("TypeScript saw %+v, want %s for %s", got, reason, claim.ID())
		}
	}
	verify("plan_in_progress")
	requireConflict(t, f.db, second, "environment_in_progress", claim.ID())
	if err := claim.Finish(t.Context(), state.ApplySucceeded); err != nil {
		t.Fatal(err)
	}
	verify("already_applied")
	requireConflict(t, f.open(t), first, "already_applied", claim.ID())

	var result struct{ Reason, ID string }
	f.typescript(t, map[string]any{"operation": "reserve", "id": f.Second, "complete": true}, &result)
	if result.Reason != "reserved" {
		t.Fatal(result)
	}
	requireConflict(t, f.db, second, "already_applied", result.ID)
}

func TestApplyRaceHasOneOwnerAndOneCompletion(t *testing.T) {
	f := newApplyFixture(t)
	approved := f.approved(t, f.First)
	type attempt struct {
		claim state.ApplyClaim
		err   error
	}
	const workers = 8
	start := make(chan struct{})
	results := make(chan attempt, workers)
	for range workers {
		db := f.open(t)
		go func() {
			<-start
			claim, err := state.ReserveVolumeApply(t.Context(), db, approved)
			results <- attempt{claim, err}
		}()
	}
	close(start)
	var winner state.ApplyClaim
	var conflicts []*state.ApplyConflict
	for range workers {
		r := <-results
		var conflict *state.ApplyConflict
		switch {
		case r.err == nil && r.claim.ID() != "" && winner.ID() == "":
			winner = r.claim
		case errors.As(r.err, &conflict) && conflict.Reason == "plan_in_progress" && r.claim.ID() == "":
			conflicts = append(conflicts, conflict)
		default:
			t.Errorf("unexpected reservation: %q %v", r.claim.ID(), r.err)
		}
	}
	if len(conflicts) != workers-1 || winner.ID() == "" {
		t.Fatal("concurrent attempts did not select a single owner")
	}
	for _, conflict := range conflicts {
		if conflict.RunID != winner.ID() {
			t.Fatal("contenders did not identify the same attempt")
		}
	}

	completions := make(chan error, workers)
	for range workers {
		go func() { completions <- winner.Finish(t.Context(), state.ApplySucceeded) }()
	}
	accepted := 0
	for range workers {
		if <-completions == nil {
			accepted++
		}
	}
	if accepted != 1 {
		t.Fatalf("%d completions accepted", accepted)
	}
	if err := winner.Finish(t.Context(), state.ApplyFailed); err == nil {
		t.Fatal("late failure overwrote success")
	}
	var count int
	var id, status string
	if err := f.db.QueryRow("SELECT count(*), id, status FROM runs WHERE type = 'apply'").Scan(&count, &id, &status); err != nil {
		t.Fatal(err)
	}
	if count != 1 || id != winner.ID() || status != "succeeded" {
		t.Fatalf("stored %d attempts, last %s %s", count, id, status)
	}
	requireConflict(t, f.open(t), approved, "already_applied", id)
}

func TestApplyRespectsAdditionalEnvironmentLocks(t *testing.T) {
	f := newApplyFixture(t)
	var held struct{ Reason, ID string }
	f.typescript(t, map[string]any{"operation": "reserve", "id": f.Independent, "locks": []string{f.EnvironmentID}}, &held)
	if held.Reason != "reserved" {
		t.Fatal(held)
	}
	requireConflict(t, f.db, f.approved(t, f.Independent), "plan_in_progress", held.ID)
	requireConflict(t, f.db, f.approved(t, f.First), "environment_in_progress", held.ID)
}

func TestApplyRetryPreservesEarlierAttempts(t *testing.T) {
	f := newApplyFixture(t)
	approved := f.approved(t, f.First)
	first := claimApply(t, f.db, approved)
	independent := claimApply(t, f.db, f.approved(t, f.Independent))
	if err := independent.Finish(t.Context(), state.ApplySucceeded); err != nil {
		t.Fatal(err)
	}
	if err := first.Finish(t.Context(), state.ApplyFailed); err != nil {
		t.Fatal(err)
	}
	second := claimApply(t, f.db, approved)
	if first.ID() == second.ID() || first.Finish(t.Context(), state.ApplySucceeded) == nil {
		t.Fatal("late success accepted after a retry")
	}
	requireConflict(t, f.db, approved, "plan_in_progress", second.ID())
	if err := second.Finish(t.Context(), state.ApplyInterrupted); err != nil {
		t.Fatal(err)
	}
	requireConflict(t, f.db, approved, "outcome_unknown", second.ID())
	var retry struct{ Reason, ID string }
	f.typescript(t, map[string]any{"operation": "reserve", "id": f.First}, &retry)
	if retry.Reason != "outcome_unknown" || retry.ID != second.ID() {
		t.Fatalf("TypeScript replayed interrupted work: %+v", retry)
	}
	var status, message string
	if err := f.db.QueryRow("SELECT status, error FROM runs WHERE id = ?", second.ID()).Scan(&status, &message); err != nil {
		t.Fatal(err)
	}
	if status != "failed" || message == "" {
		t.Fatalf("lost interruption record: %q %q", status, message)
	}
}

func TestApplyLostClaimCannotComplete(t *testing.T) {
	f := newApplyFixture(t)
	approved := f.approved(t, f.First)
	claim := claimApply(t, f.db, approved)
	if _, err := f.db.Exec("UPDATE runs SET plan = json_set(plan, '$.owner.host', 'other-host') WHERE id = ?", claim.ID()); err != nil {
		t.Fatal(err)
	}
	if claim.Finish(t.Context(), state.ApplySucceeded) == nil {
		t.Fatal("a stale owner completed another worker's attempt")
	}
	requireConflict(t, f.db, approved, "plan_in_progress", claim.ID())
	var untouched bool
	if err := f.db.QueryRow("SELECT status = 'running' AND completed_at IS NULL AND json_extract(plan,'$.owner.host') = 'other-host' FROM runs WHERE id = ?", claim.ID()).Scan(&untouched); err != nil || !untouched {
		t.Fatalf("lost ownership changed stored result: %v", err)
	}
}

func TestApplyRejectsStaleOrUnapprovedPlans(t *testing.T) {
	for name, mutation := range map[string]string{
		"billing":           "UPDATE runs SET plan = json_set(plan, '$.actions[0].billable', 0) WHERE type = 'plan'",
		"cancelled":         "UPDATE runs SET status = 'cancelled' WHERE type = 'plan'",
		"different project": "UPDATE runs SET project_id = 'foreign' WHERE type = 'plan'",
		"wrong environment": "UPDATE runs SET environment_id = (SELECT id FROM environments WHERE name = 'other') WHERE type = 'plan'",
		"stale spec":        "UPDATE project_specs SET revision = 2",
		"missing index":     "DROP INDEX idx_runs_running_apply_environment",
		"ignored insert":    "CREATE TRIGGER skip_apply BEFORE INSERT ON runs WHEN NEW.type='apply' BEGIN SELECT RAISE(IGNORE); END",
		"no approval":       "",
	} {
		t.Run(name, func(t *testing.T) {
			f := newApplyFixture(t)
			approved := f.approved(t, f.First)
			if name == "different project" {
				if _, err := f.db.Exec("INSERT INTO projects (id,name) VALUES ('foreign','other-project')"); err != nil {
					t.Fatal(err)
				}
			}
			if mutation == "" {
				approved = planner.ApprovedVolumePlan{}
			} else if _, err := f.db.Exec(mutation); err != nil {
				t.Fatal(err)
			}
			if claim, err := state.ReserveVolumeApply(t.Context(), f.db, approved); err == nil || claim.ID() != "" {
				t.Fatal("stale or unapproved plan reserved")
			}
			var count int
			if err := f.db.QueryRow("SELECT count(*) FROM runs WHERE type = 'apply'").Scan(&count); err != nil || count != 0 {
				t.Fatalf("expected no attempts, got %d: %v", count, err)
			}
		})
	}
}

func TestApplySuccessWithConflictingScopeStillPreventsReplay(t *testing.T) {
	f := newApplyFixture(t)
	approved := f.approved(t, f.First)
	claim := claimApply(t, f.db, approved)
	if err := claim.Finish(t.Context(), state.ApplySucceeded); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec("UPDATE runs SET environment_id = ? WHERE id = ?", f.Other, claim.ID()); err != nil {
		t.Fatal(err)
	}
	if next, err := state.ReserveVolumeApply(t.Context(), f.db, approved); err == nil || next.ID() != "" {
		t.Fatal("a prior success was hidden by inconsistent scope")
	}
}

func TestApplyRunningUnderConflictingProjectPreventsReplay(t *testing.T) {
	f := newApplyFixture(t)
	approved := f.approved(t, f.First)
	claim := claimApply(t, f.db, approved)
	for _, sql := range []string{
		"INSERT INTO projects (id, name) VALUES ('foreign','other-project')",
		"INSERT INTO environments (id, project_id, name) VALUES ('foreign-env','foreign','staging')",
		"UPDATE runs SET project_id = 'foreign', environment_id = 'foreign-env' WHERE type = 'apply'",
	} {
		if _, err := f.db.Exec(sql); err != nil {
			t.Fatal(err)
		}
	}
	if next, err := state.ReserveVolumeApply(t.Context(), f.db, approved); err == nil || next.ID() != "" || strings.Contains(err.Error(), claim.ID()) {
		t.Fatal("conflicting running claim was ignored or disclosed")
	}
}

func TestApplyPendingVolumeRequiresFreshPlan(t *testing.T) {
	f := newApplyFixture(t)
	approved := f.approved(t, f.First)
	claim := claimApply(t, f.db, approved)
	if _, err := f.db.Exec("UPDATE runs SET status = 'pending', completed_at = started_at WHERE id = ?", claim.ID()); err != nil {
		t.Fatal(err)
	}
	requireConflict(t, f.db, approved, "outcome_unknown", claim.ID())
	var retry struct{ Reason, ID string }
	f.typescript(t, map[string]any{"operation": "reserve", "id": f.First}, &retry)
	if retry.Reason != "outcome_unknown" || retry.ID != claim.ID() {
		t.Fatalf("TypeScript replayed pending work: %+v", retry)
	}
}

func TestApplyCancellationCannotClaimOrFinish(t *testing.T) {
	f := newApplyFixture(t)
	approved := f.approved(t, f.First)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if claim, err := state.ReserveVolumeApply(ctx, f.db, approved); !errors.Is(err, context.Canceled) || claim.ID() != "" {
		t.Fatal("cancelled attempt acquired work")
	}
	claim := claimApply(t, f.db, approved)
	if err := claim.Finish(ctx, state.ApplySucceeded); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation, got %v", err)
	}
	requireConflict(t, f.db, approved, "plan_in_progress", claim.ID())
}

func TestApplyUnreadableLockCannotFreeAnotherEnvironment(t *testing.T) {
	f := newApplyFixture(t)
	other := claimApply(t, f.db, f.approved(t, f.Independent))
	approved := f.approved(t, f.First)
	for _, damaged := range []string{"null", "[null]", "123", "[\"\"]"} {
		if _, err := f.db.Exec("UPDATE runs SET plan = json_set(plan, '$.lockEnvironmentIds', json(?)) WHERE id = ?", damaged, other.ID()); err != nil {
			t.Fatal(err)
		}
		if claim, err := state.ReserveVolumeApply(t.Context(), f.db, approved); err == nil || claim.ID() != "" {
			t.Fatalf("accepted damaged lock %s", damaged)
		}
	}
}
