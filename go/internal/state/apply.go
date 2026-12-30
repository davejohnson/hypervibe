package state

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/davejohnson/hypervibe/go/internal/planner"
	"github.com/google/uuid"
)

// ApplyConflict identifies an existing attempt. Its ID is for inspection
// only. It cannot be converted to a claim.
type ApplyConflict struct {
	Reason string
	RunID  string
}

func (c *ApplyConflict) Error() string { return c.Reason }

type applyDocument struct {
	PlanID             string   `json:"planRunId"`
	EnvironmentName    string   `json:"environmentName"`
	SpecRevision       int64    `json:"specRevision"`
	LockEnvironmentIDs []string `json:"lockEnvironmentIds"`
	Owner              struct {
		PID  int    `json:"pid"`
		Host string `json:"host"`
	} `json:"owner"`
}

type ApplyClaim struct {
	db       *sql.DB
	scope    planner.ReviewScope
	id       string
	document string
}

func (c ApplyClaim) ID() string { return c.id }

// ReserveVolumeApply uses the same runs and unique indexes as TypeScript.
// The injected SQLite writer uses BEGIN IMMEDIATE so competing connections
// see the winning insert before checking the plan and environment locks.
func ReserveVolumeApply(ctx context.Context, db *sql.DB, approved planner.ApprovedVolumePlan) (ApplyClaim, error) {
	scope, ok := approved.ReservationScope()
	if !ok {
		return ApplyClaim{}, errors.New("no approved volume changes to reserve")
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return ApplyClaim{}, fmt.Errorf("begin apply reservation: %w", err)
	}
	defer tx.Rollback()
	if err := checkHistory(ctx, tx); err != nil {
		return ApplyClaim{}, fmt.Errorf("check apply schema: %w", err)
	}
	name, err := savedVolumePlan(ctx, tx, scope)
	if err != nil {
		return ApplyClaim{}, err
	}
	if err := checkApplyConflicts(ctx, tx, scope); err != nil {
		return ApplyClaim{}, err
	}

	id, err := uuid.NewRandom()
	if err != nil {
		return ApplyClaim{}, fmt.Errorf("allocate apply ID: %w", err)
	}
	doc := applyDocument{PlanID: scope.PlanID, EnvironmentName: name, SpecRevision: scope.SpecRevision,
		LockEnvironmentIDs: []string{scope.EnvironmentID}}
	doc.Owner.PID = os.Getpid()
	doc.Owner.Host, err = os.Hostname()
	if err != nil || doc.Owner.Host == "" {
		return ApplyClaim{}, errors.New("cannot identify apply owner")
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		return ApplyClaim{}, fmt.Errorf("encode apply reservation: %w", err)
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err = tx.ExecContext(ctx, `
		INSERT INTO runs (id, project_id, environment_id, type, status, plan, receipts, started_at, created_at)
		VALUES (?, ?, ?, 'apply', 'running', ?, '[]', ?, ?)`,
		id.String(), scope.ProjectID, scope.EnvironmentID, string(raw), now, now)
	if err != nil {
		return ApplyClaim{}, fmt.Errorf("reserve apply: %w", err)
	}
	// An ignored insert or a trigger that rewrites ownership must never
	// hand a caller permission to start work.
	var held bool
	err = tx.QueryRowContext(ctx, `
		SELECT EXISTS(SELECT 1 FROM runs WHERE id = ? AND project_id = ? AND environment_id = ?
		  AND type = 'apply' AND status = 'running' AND completed_at IS NULL AND plan = ?)`,
		id.String(), scope.ProjectID, scope.EnvironmentID, string(raw)).Scan(&held)
	if err != nil || !held {
		return ApplyClaim{}, errors.New("apply reservation was not stored with its original owner")
	}
	if err := tx.Commit(); err != nil {
		return ApplyClaim{}, fmt.Errorf("commit apply reservation: %w", err)
	}
	return ApplyClaim{db: db, scope: scope, id: id.String(), document: string(raw)}, nil
}

// The existing read-only inspector also supports historical databases.
// Reservations require the reconciled apply indexes and a current spec.
func savedVolumePlan(ctx context.Context, tx *sql.Tx, scope planner.ReviewScope) (string, error) {
	var name string
	var raw []byte
	err := tx.QueryRowContext(ctx, `
		SELECT e.name, r.plan FROM runs r
		JOIN environments e ON e.id = r.environment_id AND e.project_id = r.project_id
		WHERE r.id = ? AND r.project_id = ? AND r.environment_id = ?
		  AND r.type = 'plan' AND r.status = 'succeeded' AND typeof(r.plan) = 'text'
		  AND EXISTS (SELECT 1 FROM schema_migrations WHERE version = 13)
		  AND (SELECT max(revision) FROM project_specs WHERE project_id = r.project_id) = ?`,
		scope.PlanID, scope.ProjectID, scope.EnvironmentID, scope.SpecRevision).Scan(&name, &raw)
	if err != nil {
		return "", fmt.Errorf("check saved volume plan: %w", err)
	}
	var doc struct {
		Kind                string         `json:"kind"`
		Scope               string         `json:"scope"`
		EnvironmentName     string         `json:"environmentName"`
		ObservedFingerprint string         `json:"observedFingerprint"`
		SpecRevision        int64          `json:"specRevision"`
		LockEnvironmentIDs  jsontext.Value `json:"lockEnvironmentIds"`
		LockResourceKeys    jsontext.Value `json:"lockResourceKeys"`
	}
	if sha256.Sum256(raw) != scope.SavedPlanHash || json.Unmarshal(raw, &doc) != nil ||
		doc.Kind != "hv_plan" || doc.Scope != "service-volumes" || doc.EnvironmentName != name ||
		doc.SpecRevision != scope.SpecRevision || doc.ObservedFingerprint != scope.StateRevision ||
		len(doc.LockEnvironmentIDs) != 0 || len(doc.LockResourceKeys) != 0 {
		return "", errors.New("saved volume plan changed or requires unsupported locks")
	}
	return name, nil
}

func checkApplyConflicts(ctx context.Context, tx *sql.Tx, scope planner.ReviewScope) error {
	// Plan IDs are globally unique. Conflicting local scope must block a
	// duplicate before work starts, not just at the success index.
	var id, status, projectID, environmentID string
	err := tx.QueryRowContext(ctx, `
		SELECT id, status, project_id, environment_id FROM runs WHERE type = 'apply'
		  AND (status IN ('succeeded','pending') OR (status = 'failed' AND error = ?))
		  AND CASE WHEN json_valid(plan) THEN json_extract(plan, '$.planRunId') END = ?
		ORDER BY status = 'succeeded' DESC, created_at LIMIT 1`,
		interruptedApply, scope.PlanID).Scan(&id, &status, &projectID, &environmentID)
	if err == nil {
		if projectID != scope.ProjectID || environmentID != scope.EnvironmentID {
			return errors.New("previous apply has inconsistent scope")
		}
		if status == "succeeded" {
			return &ApplyConflict{Reason: "already_applied", RunID: id}
		}
		return &ApplyConflict{Reason: "outcome_unknown", RunID: id}
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("check previous apply: %w", err)
	}

	// A migration targeting another environment can hold this one too.
	// Never infer that a worker has stopped from the age of its record.
	rows, err := tx.QueryContext(ctx, `
		SELECT id, project_id, environment_id, plan FROM runs
		WHERE type = 'apply' AND status = 'running'
		  AND (project_id = ? OR CASE WHEN json_valid(plan) THEN json_extract(plan, '$.planRunId') END = ?)
		ORDER BY created_at`, scope.ProjectID, scope.PlanID)
	if err != nil {
		return fmt.Errorf("check active applies: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var raw []byte
		if err := rows.Scan(&id, &projectID, &environmentID, &raw); err != nil {
			return fmt.Errorf("read active apply: %w", err)
		}
		var active struct {
			PlanID string         `json:"planRunId"`
			Locks  jsontext.Value `json:"lockEnvironmentIds"`
		}
		if json.Unmarshal(raw, &active) != nil || strings.TrimSpace(active.PlanID) == "" {
			return errors.New("unreadable active apply")
		}
		if active.PlanID == scope.PlanID {
			if projectID != scope.ProjectID || environmentID != scope.EnvironmentID {
				return errors.New("active apply has inconsistent scope")
			}
			return &ApplyConflict{Reason: "plan_in_progress", RunID: id}
		}
		// Legacy attempts can omit the list. An explicit null is damage,
		// not evidence that a migration holds no additional environments.
		var locks []string
		if len(active.Locks) > 0 && (json.Unmarshal(active.Locks, &locks) != nil || locks == nil ||
			slices.ContainsFunc(locks, func(s string) bool { return strings.TrimSpace(s) == "" })) {
			return errors.New("unreadable active environment locks")
		}
		if environmentID == scope.EnvironmentID || slices.Contains(locks, scope.EnvironmentID) {
			return &ApplyConflict{Reason: "environment_in_progress", RunID: id}
		}
	}
	return rows.Err()
}

type ApplyOutcome string

const (
	ApplySucceeded   ApplyOutcome = "succeeded"
	ApplyFailed      ApplyOutcome = "failed"
	ApplyInterrupted ApplyOutcome = "interrupted"
)

// Finish consumes the claim in the result write. A repeated or late
// completion must never overwrite a terminal result or another owner's work.
func (c ApplyClaim) Finish(ctx context.Context, outcome ApplyOutcome) error {
	if c.db == nil {
		return errors.New("missing apply claim")
	}
	var message *string
	switch outcome {
	case ApplySucceeded, ApplyFailed:
	case ApplyInterrupted:
		outcome = ApplyFailed
		message = new(interruptedApply)
	default:
		return errors.New("invalid apply outcome")
	}
	result, err := c.db.ExecContext(ctx, `
		UPDATE runs SET status = ?, completed_at = ?, error = ?
		WHERE id = ? AND project_id = ? AND environment_id = ? AND type = 'apply'
		  AND status = 'running' AND completed_at IS NULL AND plan = ?`,
		outcome, time.Now().UTC().Format(time.RFC3339Nano), message, c.id,
		c.scope.ProjectID, c.scope.EnvironmentID, c.document)
	if err != nil {
		return fmt.Errorf("finish apply: %w", err)
	}
	changed, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("verify apply completion: %w", err)
	}
	if changed != 1 {
		return errors.New("apply claim lost or already completed")
	}
	return nil
}
