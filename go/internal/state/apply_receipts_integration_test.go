//go:build integration

package state

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"testing"
	"time"
)

func (f *applyFixture) checkSteps(t *testing.T, id, status string, interrupted bool, events ...string) {
	t.Helper()
	var saved struct {
		Status   string
		Receipts []struct{ Step, Status, Timestamp string }
	}
	f.typescript(t, map[string]string{"operation": "inspect", "id": id}, &saved)
	// Closing a raw snapshot file in the writer process releases SQLite's
	// POSIX locks. Inspect from a separate process just like the Go CLI.
	output := f.worker(t, "inspect", id, 0)
	var run Run
	if err := json.NewDecoder(bytes.NewReader(output)).Decode(&run); err != nil {
		t.Fatalf("read Go run history: %v", err)
	}
	if run.Status != status || run.Interrupted != interrupted || saved.Status != status ||
		len(run.Receipts) != len(events) || len(saved.Receipts) != len(events) {
		t.Fatalf("Go saw %+v, TypeScript saw %+v, want %s %v", run, saved, status, events)
	}
	for i, event := range events {
		raw, receipt := saved.Receipts[i], run.Receipts[i]
		if raw.Step+" "+raw.Status != event || receipt.Status != raw.Status ||
			receipt.StepNumber != i/2+1 || receipt.Timestamp != raw.Timestamp {
			t.Fatalf("receipt %d, Go saw %+v, TypeScript saw %+v, want %s", i, receipt, raw, event)
		}
	}
}

const (
	startDisk    = "volume:web:filesystem pending"
	endDisk      = "volume:web:filesystem success"
	startNetwork = "volume:web:network pending"
)

func finishDisk(t *testing.T, first applyStep) *ApplyClaim {
	t.Helper()
	if first.action.ID != "volume:web:filesystem" {
		t.Fatal("wrong first change")
	}
	next, err := first.finish(t.Context(), applySucceeded, nil)
	if err != nil || next == nil {
		t.Fatalf("missing second change: %v", err)
	}
	return next
}

func TestApplyReceiptOrder(t *testing.T) {
	for _, outcome := range []applyOutcome{applySucceeded, applyNoEffect} {
		t.Run(string(outcome), func(t *testing.T) {
			f := newApplyFixture(t)
			approved := f.approved(t, f.Staged)
			claim := claimApply(t, f.db, approved)
			first := beginStep(t, claim)
			if err := claim.Abort(t.Context()); err == nil {
				t.Fatal("old claim released a pending step")
			}
			if next, err := first.finish(t.Context(), "", nil); err == nil || next != nil {
				t.Fatal("empty result released a step")
			}
			next := finishDisk(t, first)
			if again, err := claim.begin(t.Context(), nil); err == nil || again.action.ID != "" {
				t.Fatal("restarted a completed change")
			}
			second := beginStep(t, *next)
			if second.action.ID != "volume:web:network" {
				t.Fatal("wrong second change")
			}
			for _, late := range []applyOutcome{applyNoEffect, applySucceeded, applyInterrupted} {
				if duplicate, err := first.finish(t.Context(), late, nil); err == nil || duplicate != nil {
					t.Fatalf("late %s changed an active sibling", late)
				}
			}
			finishLast(t, second, outcome)
			status, last, reason := "succeeded", "success", "already_applied"
			if outcome == applyNoEffect {
				status, last, reason = "pending", "failure", "outcome_unknown"
			}
			f.checkSteps(t, claim.ID(), status, false, startDisk, endDisk, startNetwork, "volume:web:network "+last)
			requireConflict(t, f.db, approved, reason, claim.ID())
			var result struct{ Reason, ID string }
			f.typescript(t, map[string]string{"operation": "reserve", "id": f.Staged}, &result)
			if result.Reason != reason || result.ID != claim.ID() {
				t.Fatalf("TypeScript retried completed work: %+v", result)
			}
		})
	}
}

func TestApplyBeginRequiresStoredIntent(t *testing.T) {
	for name, mutation := range map[string]string{
		"stale review":    "UPDATE project_specs SET revision = 2",
		"foreign owner":   "UPDATE runs SET plan = json_set(plan, '$.owner.host', 'elsewhere') WHERE type = 'apply'",
		"replaced intent": "CREATE TRIGGER clear_intent AFTER UPDATE OF receipts ON runs BEGIN UPDATE runs SET receipts = '[]' WHERE id = NEW.id; END",
		"ignored write":   "CREATE TRIGGER ignore_intent BEFORE UPDATE OF receipts ON runs BEGIN SELECT RAISE(IGNORE); END",
	} {
		t.Run(name, func(t *testing.T) {
			f := newApplyFixture(t)
			claim := claimApply(t, f.db, f.approved(t, f.First))
			if _, err := f.db.Exec(mutation); err != nil {
				t.Fatal(err)
			}
			if step, err := claim.begin(t.Context(), nil); err == nil || step.action.ID != "" {
				t.Fatal("unverified intent authorized work")
			}
			var untouched bool
			if err := f.db.QueryRow("SELECT receipts = '[]' AND status = 'running' FROM runs WHERE id = ?", claim.ID()).Scan(&untouched); err != nil || !untouched {
				t.Fatalf("unexpected stored intent: %v", err)
			}
		})
	}
}

func TestApplyAbortBetweenChanges(t *testing.T) {
	f := newApplyFixture(t)
	approved := f.approved(t, f.Staged)
	before := claimApply(t, f.db, approved)
	if err := before.Abort(t.Context()); err != nil {
		t.Fatal(err)
	}
	f.checkSteps(t, before.ID(), "failed", false)
	claim := claimApply(t, f.db, approved)
	next := finishDisk(t, beginStep(t, claim))
	if err := next.Abort(t.Context()); err != nil {
		t.Fatal(err)
	}
	f.checkSteps(t, claim.ID(), "pending", false, startDisk, endDisk)
	requireConflict(t, f.db, approved, "outcome_unknown", claim.ID())
}

func (f *applyFixture) worker(t *testing.T, point, id string, exitCode int) []byte {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(f)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestApplyWorker$")
	cmd.Dir = f.dir
	cmd.Stdin = bytes.NewReader(raw)
	cmd.Env = []string{"HOME=" + f.dir, "HYPERVIBE_DATA_DIR=" + f.dir, "HV_TEST_WORKER=" + point, "HV_TEST_RUN=" + id}
	output, err := cmd.CombinedOutput()
	if cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != exitCode {
		t.Fatalf("worker missed exit point: %v %s", err, output)
	}
	return output
}

// Only the child sees this marker and a synthetic fixture on stdin.
func TestApplyWorker(t *testing.T) {
	if point := os.Getenv("HV_TEST_WORKER"); point != "" {
		var f applyFixture
		if err := json.NewDecoder(os.Stdin).Decode(&f); err != nil {
			t.Fatal(err)
		}
		dir, err := os.Getwd()
		if err != nil || dir != os.Getenv("HYPERVIBE_DATA_DIR") || dir != os.Getenv("HOME") || f.Staged == "" {
			t.Fatal("expected disposable worker directory")
		}
		if point == "inspect" {
			run, err := NewReader().Run(t.Context(), RunQuery{Project: "test-app", Environment: "staging", RunID: os.Getenv("HV_TEST_RUN")})
			if err != nil || run == nil {
				t.Fatalf("inspect run: %v", err)
			}
			if err := json.NewEncoder(os.Stdout).Encode(run); err != nil {
				t.Fatal(err)
			}
			return
		}
		f.dir = dir
		if point == "during write" || point == "before verification" {
			f.exitDuringExecution(t, point)
		}
		if point == "network dispatch" || point == "network verification" {
			f.exitDuringNetwork(t, point)
		}
		f.db = f.open(t)
		claim := claimApply(t, f.db, f.approved(t, f.Staged))
		next := finishDisk(t, beginStep(t, claim))
		if point != "first result" {
			second := beginStep(t, *next)
			if point == "last result" {
				finishLast(t, second, applySucceeded)
			}
		}
		// Exit without running any cleanup, including SQLite close.
		os.Exit(17)
	}
}

func TestApplyRecoveryAfterWorkerExit(t *testing.T) {
	for _, point := range []string{"first result", "second intent", "last result"} {
		t.Run(point, func(t *testing.T) {
			f := newApplyFixture(t)
			f.worker(t, point, "", 17)
			var id string
			if err := f.db.QueryRow("SELECT id FROM runs WHERE type = 'apply'").Scan(&id); err != nil {
				t.Fatal(err)
			}
			approved := f.approved(t, f.Staged)
			events := []string{startDisk, endDisk}
			if point != "first result" {
				events = append(events, startNetwork)
			}
			if point == "first result" {
				conflict := requireConflict(t, f.db, approved, "plan_in_progress", id)
				if err := conflict.MarkInterrupted(t.Context()); err != nil {
					t.Fatal(err)
				}
				if conflict.MarkInterrupted(t.Context()) == nil {
					t.Fatal("duplicate recovery changed completed attempt")
				}
			}
			// At the second intent the shipping repository discovers the dead owner first.
			var got struct{ Reason, ID string }
			f.typescript(t, map[string]string{"operation": "reserve", "id": f.Staged}, &got)
			status, reason := "failed", "outcome_unknown"
			if point == "last result" {
				status, reason = "succeeded", "already_applied"
				events = append(events, "volume:web:network success")
			}
			if got.Reason != reason || got.ID != id {
				t.Fatalf("TypeScript replayed crashed worker: %+v", got)
			}
			requireConflict(t, f.db, approved, reason, id)
			f.checkSteps(t, id, status, status == "failed", events...)
			fresh := claimApply(t, f.db, f.approved(t, f.Second))
			if err := fresh.Abort(t.Context()); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestApplyRecoveryRequiresSameDeadOwnerAndHistory(t *testing.T) {
	for name, mutation := range map[string]string{
		"foreign host":        "plan = json_set(plan,'$.owner.host','another-machine')",
		"unknown owner":       "plan = json_remove(plan,'$.owner')",
		"truncated PID":       "plan = json_set(plan,'$.owner.pid',4294967297)",
		"unreadable receipts": "receipts = 'null'",
		"new receipt":         "receipts = json_array(json_object('step','volume:web','status','pending','timestamp',started_at))",
	} {
		t.Run(name, func(t *testing.T) {
			f := newApplyFixture(t)
			var held struct{ Reason, ID string }
			f.typescript(t, map[string]string{"operation": "reserve", "id": f.First}, &held)
			if held.Reason != "reserved" {
				t.Fatal(held)
			}
			approved := f.approved(t, f.First)
			old := requireConflict(t, f.db, approved, "plan_in_progress", held.ID)
			if _, err := f.db.Exec("UPDATE runs SET "+mutation+" WHERE id = ?", held.ID); err != nil {
				t.Fatal(err)
			}
			if old.MarkInterrupted(t.Context()) == nil {
				t.Fatal("stale recovery changed the stored attempt")
			}
			current := requireConflict(t, f.db, approved, "plan_in_progress", held.ID)
			err := current.MarkInterrupted(t.Context())
			if name == "new receipt" {
				if err != nil {
					t.Fatal(err)
				}
				f.checkSteps(t, held.ID, "failed", true, "volume:web pending")
			} else if err == nil {
				t.Fatal("uncertain owner or history released the reservation")
			}
		})
	}
}

func TestApplyRejectsLostPendingReceipt(t *testing.T) {
	f := newApplyFixture(t)
	approved := f.approved(t, f.First)
	claim := claimApply(t, f.db, approved)
	step := beginStep(t, claim)
	if _, err := f.db.Exec("UPDATE runs SET receipts = json_set(receipts,'$[0].step','volume:other') WHERE id = ?", claim.ID()); err != nil {
		t.Fatal(err)
	}
	if next, err := step.finish(t.Context(), applySucceeded, nil); err == nil || next != nil {
		t.Fatal("a mismatched receipt allowed completion")
	}
	requireConflict(t, f.db, approved, "plan_in_progress", claim.ID())
	f.checkSteps(t, claim.ID(), "running", false, "volume:other pending")
}

func TestApplyTruncatedHistoryCannotReviveAClaim(t *testing.T) {
	f := newApplyFixture(t)
	claim := claimApply(t, f.db, f.approved(t, f.First))
	copy := claim
	beginStep(t, claim)
	if _, err := f.db.Exec("UPDATE runs SET receipts = '[]' WHERE id = ?", claim.ID()); err != nil {
		t.Fatal(err)
	}
	if step, err := copy.begin(t.Context(), nil); err == nil || step.action.ID != "" {
		t.Fatal("deleted receipt revived the old claim")
	}
	if copy.Abort(t.Context()) == nil {
		t.Fatal("deleted receipt permitted a retry")
	}
}

func TestApplyEarlierTypeScriptSuccessBlocksReplay(t *testing.T) {
	for _, status := range []string{"failed", "blocked"} {
		t.Run(status, func(t *testing.T) {
			f := newApplyFixture(t)
			var prior struct{ Reason, ID string }
			f.typescript(t, map[string]string{"operation": "reserve", "id": f.Staged, "partial": status}, &prior)
			if prior.Reason != "reserved" {
				t.Fatal(prior)
			}
			requireConflict(t, f.db, f.approved(t, f.Staged), "outcome_unknown", prior.ID)
		})
	}
}

func TestApplyTypeScriptCanRetryAfterNoEffect(t *testing.T) {
	f := newApplyFixture(t)
	claim := claimApply(t, f.db, f.approved(t, f.First))
	finishLast(t, beginStep(t, claim), applyNoEffect)
	f.checkSteps(t, claim.ID(), "failed", false, "volume:web pending", "volume:web failure")
	var retry struct{ Reason, ID string }
	f.typescript(t, map[string]string{"operation": "reserve", "id": f.First}, &retry)
	if retry.Reason != "reserved" || retry.ID == claim.ID() {
		t.Fatalf("expected a new attempt after confirmed no effect: %+v", retry)
	}
}

func TestApplyRecoveryRequiresOriginalVolumeScope(t *testing.T) {
	f := newApplyFixture(t)
	var held struct{ Reason, ID string }
	f.typescript(t, map[string]string{"operation": "reserve", "id": f.First}, &held)
	current := f.approved(t, f.Second)
	conflict := requireConflict(t, f.db, current, "environment_in_progress", held.ID)
	if _, err := f.db.Exec("UPDATE runs SET plan = json_set(plan, '$.scope', 'infrastructure-engine') WHERE id = ?", f.First); err != nil {
		t.Fatal(err)
	}
	if conflict.MarkInterrupted(t.Context()) == nil {
		t.Fatal("volume recovery closed a different workflow")
	}
	requireConflict(t, f.db, current, "environment_in_progress", held.ID)
}

func TestApplyRecoveryAfterSpecChange(t *testing.T) {
	f := newApplyFixture(t)
	f.worker(t, "first result", "", 17)
	var id string
	if err := f.db.QueryRow("SELECT id FROM runs WHERE type = 'apply'").Scan(&id); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec("UPDATE project_specs SET revision = 2"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec("UPDATE runs SET plan = json_set(plan, '$.specRevision', 2) WHERE id = ?", f.Second); err != nil {
		t.Fatal(err)
	}
	if stale, err := ReserveVolumeApply(t.Context(), f.db, f.approved(t, f.Staged)); err == nil || stale.ID() != "" {
		t.Fatal("stale plan got work")
	}
	current := f.approved(t, f.Second)
	conflict := requireConflict(t, f.db, current, "environment_in_progress", id)
	if err := conflict.MarkInterrupted(t.Context()); err != nil {
		t.Fatal(err)
	}
	f.checkSteps(t, id, "failed", true, startDisk, endDisk)
	claimApply(t, f.db, current)
}

func TestApplyUnresolvedIntentBlocksBothRuntimes(t *testing.T) {
	for _, scenario := range []string{"sibling failure", "duplicate intent"} {
		t.Run(scenario, func(t *testing.T) {
			f := newApplyFixture(t)
			approved := f.approved(t, f.Staged)
			claim := claimApply(t, f.db, approved)
			finishLast(t, beginStep(t, claim), applyNoEffect)
			mutation := "json_set(receipts, '$[1].step', 'volume:web:network')"
			if scenario == "duplicate intent" {
				mutation = "json_array(receipts -> 0, receipts -> 0, receipts -> 1)"
			}
			if _, err := f.db.Exec("UPDATE runs SET receipts = "+mutation+" WHERE id = ?", claim.ID()); err != nil {
				t.Fatal(err)
			}
			requireConflict(t, f.db, approved, "outcome_unknown", claim.ID())
			var got struct{ Reason, ID string }
			f.typescript(t, map[string]string{"operation": "reserve", "id": f.Staged}, &got)
			if got.Reason != "outcome_unknown" || got.ID != claim.ID() {
				t.Errorf("TypeScript replayed unresolved intent: %+v", got)
			}
		})
	}
}
