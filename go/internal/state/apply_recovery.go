package state

import (
	"context"
	"database/sql"
	"encoding/json/v2"
	"errors"
	"os"
	"slices"
	"syscall"
)

type runningApply struct {
	applyAttempt
	environment string
	receipts    string
}

// MarkInterrupted closes only the exact single-environment volume attempt
// observed during reservation. It never issues work or infers an outcome.
func (c *ApplyConflict) MarkInterrupted(ctx context.Context) error {
	r := c.observed
	if r == nil || c.RunID != r.id {
		return errors.New("no matching running volume apply")
	}
	var doc applyDocument
	if json.Unmarshal([]byte(r.document), &doc, json.RejectUnknownMembers(true)) != nil ||
		doc.EnvironmentName != r.environment || !slices.Equal(doc.LockEnvironmentIDs, []string{r.scope.EnvironmentID}) {
		return errors.New("cannot verify interrupted apply scope")
	}
	now := applyTime()
	run := Run{Type: "apply", Status: "failed", StartedAt: &r.started, CompletedAt: &now}
	if err := run.readEvidence([]byte(r.receipts), true, nil); err != nil {
		return err
	}
	if !localOwnerGone(doc) {
		return errors.New("cannot confirm that the local apply owner stopped")
	}
	return r.store(ctx, applyUpdate{before: r.receipts, after: r.receipts, status: "failed",
		completed: &now, message: new(interruptedApply), recovery: &doc})
}

// A current plan can discover a dead worker after a spec edit. Verify the
// original plan's own revision without granting it new work.
func (r applyAttempt) checkRecoveryPlan(ctx context.Context, tx *sql.Tx, doc applyDocument) error {
	plan, err := readScopedPlan(ctx, tx, r.scope.ProjectID, r.scope.EnvironmentID, doc.PlanID, "service-volumes")
	if err != nil {
		return err
	}
	if plan.EnvironmentName != doc.EnvironmentName || plan.SpecRevision != doc.SpecRevision {
		return errors.New("interrupted attempt does not match the saved plan")
	}
	return nil
}

// A reused PID, permission error or unsupported process check leaves the
// reservation intact. Never signal a process group or a truncated PID.
func localOwnerGone(doc applyDocument) bool {
	host, err := os.Hostname()
	pid := doc.Owner.PID
	if err != nil || host == "" || host != doc.Owner.Host || pid <= 0 || pid > 1<<31-1 || pid == os.Getpid() {
		return false
	}
	process, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	defer process.Release()
	return errors.Is(process.Signal(syscall.Signal(0)), os.ErrProcessDone)
}
