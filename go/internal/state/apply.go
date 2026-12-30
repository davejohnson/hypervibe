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
	"sync/atomic"

	"github.com/davejohnson/hypervibe/go/internal/planner"
	"github.com/google/uuid"
)

// ApplyConflict identifies an existing attempt. Its ID is for inspection
// only. It cannot be converted to a claim.
type ApplyConflict struct {
	Reason   string
	RunID    string
	observed *runningApply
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

type applyAttempt struct {
	db       *sql.DB
	checkout *volumeSync
	scope    planner.ReviewScope
	browser  bool
	id       string
	document string
	started  string
}

type ApplyClaim struct {
	applyAttempt
	approved  planner.ApprovedVolumePlan
	spent     *atomic.Bool
	bound     []planner.VolumeAction
	remaining []planner.ComponentDecision
	receipts  []applyReceipt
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
	changes := approved.Changes()
	if err := checkReceiptCapacity(changes); err != nil {
		return ApplyClaim{}, err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return ApplyClaim{}, fmt.Errorf("begin apply reservation: %w", err)
	}
	defer tx.Rollback()
	if err := checkHistory(ctx, tx); err != nil {
		return ApplyClaim{}, fmt.Errorf("check apply schema: %w", err)
	}
	plan, err := savedVolumePlan(ctx, tx, scope)
	if err != nil {
		return ApplyClaim{}, err
	}
	if err := checkApplyConflicts(ctx, tx, db, scope, plan.EnvironmentName); err != nil {
		return ApplyClaim{}, err
	}
	browser := approved.RequiresBrowserApproval()
	if browser {
		if err := checkUnusedConsent(ctx, tx, scope.PlanID); err != nil {
			return ApplyClaim{}, err
		}
		if err := recheckConsent(ctx, tx, scope, plan); err != nil {
			return ApplyClaim{}, err
		}
	}

	id, err := uuid.NewRandom()
	if err != nil {
		return ApplyClaim{}, fmt.Errorf("allocate apply ID: %w", err)
	}
	doc := applyDocument{PlanID: scope.PlanID, EnvironmentName: plan.EnvironmentName, SpecRevision: scope.SpecRevision,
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
	now := applyTime()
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
		  AND type = 'apply' AND status = 'running' AND completed_at IS NULL AND plan = ?
		  AND started_at = ? AND receipts = '[]' AND error IS NULL)`,
		id.String(), scope.ProjectID, scope.EnvironmentID, string(raw), now).Scan(&held)
	if err != nil || !held {
		return ApplyClaim{}, errors.New("apply reservation was not stored with its original owner")
	}
	if err := tx.Commit(); err != nil {
		return ApplyClaim{}, fmt.Errorf("commit apply reservation: %w", err)
	}
	return ApplyClaim{
		applyAttempt: applyAttempt{db: db, scope: scope, browser: browser, id: id.String(), document: string(raw), started: now},
		spent:        new(atomic.Bool), approved: approved, bound: approved.BoundComponents(), remaining: changes,
	}, nil
}

type storedPlan struct {
	Kind                string         `json:"kind"`
	Scope               string         `json:"scope"`
	EnvironmentName     string         `json:"environmentName"`
	ObservedFingerprint string         `json:"observedFingerprint"`
	SpecRevision        int64          `json:"specRevision"`
	LockEnvironmentIDs  jsontext.Value `json:"lockEnvironmentIds"`
	LockResourceKeys    jsontext.Value `json:"lockResourceKeys"`
	raw                 []byte
	bindings            []byte
	created             string
	latest              int64
}

func readScopedPlan(ctx context.Context, tx *sql.Tx, projectID, environmentID, planID, scope string) (storedPlan, error) {
	var name string
	var doc storedPlan
	err := tx.QueryRowContext(ctx, `
		SELECT e.name, e.platform_bindings, r.plan, r.created_at, (SELECT max(revision) FROM project_specs WHERE project_id = r.project_id)
		FROM runs r JOIN projects p ON p.id = r.project_id
		JOIN environments e ON e.id = r.environment_id AND e.project_id = p.id
		WHERE r.id = ? AND r.project_id = ? AND r.environment_id = ?
		  AND r.type = 'plan' AND r.status = 'succeeded' AND typeof(r.plan) = 'text'
		  AND EXISTS (SELECT 1 FROM schema_migrations WHERE version = 13)`,
		planID, projectID, environmentID).Scan(&name, &doc.bindings, &doc.raw, &doc.created, &doc.latest)
	if err != nil {
		return storedPlan{}, fmt.Errorf("check saved plan: %w", err)
	}
	if json.Unmarshal(doc.raw, &doc) != nil || doc.Kind != "hv_plan" || doc.Scope != scope ||
		doc.EnvironmentName != name || doc.SpecRevision < 1 || doc.SpecRevision > doc.latest ||
		len(doc.LockEnvironmentIDs) != 0 || len(doc.LockResourceKeys) != 0 {
		return storedPlan{}, errors.New("invalid saved plan or unsupported locks")
	}
	return doc, nil
}

func savedVolumePlan(ctx context.Context, tx *sql.Tx, scope planner.ReviewScope) (storedPlan, error) {
	doc, err := readScopedPlan(ctx, tx, scope.ProjectID, scope.EnvironmentID, scope.PlanID, "service-volumes")
	if err != nil {
		return storedPlan{}, err
	}
	if sha256.Sum256(doc.raw) != scope.SavedPlanHash || doc.SpecRevision != scope.SpecRevision ||
		doc.latest != scope.SpecRevision || doc.ObservedFingerprint != scope.StateRevision {
		return storedPlan{}, errors.New("saved volume plan changed")
	}
	return doc, nil
}

func checkApplyConflicts(ctx context.Context, tx *sql.Tx, db *sql.DB, scope planner.ReviewScope, name string) error {
	// Plan IDs are globally unique. Conflicting local scope must block a
	// duplicate before work starts, not just at the success index.
	var id, status, projectID, environmentID string
	err := tx.QueryRowContext(ctx, `
		SELECT id, status, project_id, environment_id FROM runs WHERE type = 'apply'
		  AND CASE WHEN json_valid(plan) THEN json_extract(plan, '$.planRunId') END = ?
		  AND CASE
		    WHEN status = 'succeeded' OR (status = 'failed' AND error = ?) THEN 1
		    WHEN status = 'pending' THEN 1
		    WHEN status NOT IN ('failed','blocked','cancelled') THEN 0
		    WHEN json_type(receipts) IS NOT 'array' THEN 1
		    -- Only one pending write followed by its own confirmed failure
		    -- proves no effect. A sibling or duplicate intent remains unresolved.
		    WHEN status = 'failed' AND json_array_length(receipts) = 2
		      AND json_extract(receipts, '$[0].status') = 'pending'
		      AND json_extract(receipts, '$[1].status') = 'failure'
		      AND json_type(receipts, '$[0].step') = 'text'
		      AND trim(json_extract(receipts, '$[0].step')) <> ''
		      AND json_extract(receipts, '$[0].step') = json_extract(receipts, '$[1].step') THEN 0
		    ELSE EXISTS (
		      SELECT 1 FROM json_each(receipts) r
		      WHERE coalesce(json_extract(r.value, '$.status'), '') NOT IN ('failure','blocked','skipped')
		    )
		    END
		ORDER BY status = 'succeeded' DESC, created_at LIMIT 1`,
		scope.PlanID, interruptedApply).Scan(&id, &status, &projectID, &environmentID)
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
		SELECT id, project_id, environment_id, plan, started_at,
		       CASE WHEN typeof(receipts) = 'text' AND length(CAST(receipts AS BLOB)) <= ? THEN receipts END
		FROM runs
		WHERE type = 'apply' AND status = 'running'
		  AND (project_id = ? OR CASE WHEN json_valid(plan) THEN json_extract(plan, '$.planRunId') END = ?)
		ORDER BY created_at`, maxReceiptBytes, scope.ProjectID, scope.PlanID)
	if err != nil {
		return fmt.Errorf("check active applies: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var raw, receipts []byte
		var started sql.NullString
		if err := rows.Scan(&id, &projectID, &environmentID, &raw, &started, &receipts); err != nil {
			return fmt.Errorf("read active apply: %w", err)
		}
		var active struct {
			PlanID string         `json:"planRunId"`
			Locks  jsontext.Value `json:"lockEnvironmentIds"`
		}
		if json.Unmarshal(raw, &active) != nil || strings.TrimSpace(active.PlanID) == "" {
			return errors.New("unreadable active apply")
		}
		if active.PlanID == scope.PlanID && (projectID != scope.ProjectID || environmentID != scope.EnvironmentID) {
			return errors.New("active apply has inconsistent scope")
		}
		if environmentID == scope.EnvironmentID {
			reason := "environment_in_progress"
			if active.PlanID == scope.PlanID {
				reason = "plan_in_progress"
			}
			return &ApplyConflict{Reason: reason, RunID: id, observed: &runningApply{
				applyAttempt: applyAttempt{db: db, scope: scope, id: id, document: string(raw), started: started.String},
				environment:  name, receipts: string(receipts),
			}}
		}
		// Legacy attempts can omit the list. An explicit null is damage,
		// not evidence that a migration holds no additional environments.
		var locks []string
		if len(active.Locks) > 0 && (json.Unmarshal(active.Locks, &locks) != nil || locks == nil ||
			slices.ContainsFunc(locks, func(s string) bool { return strings.TrimSpace(s) == "" })) {
			return errors.New("unreadable active environment locks")
		}
		if slices.Contains(locks, scope.EnvironmentID) {
			return &ApplyConflict{Reason: "environment_in_progress", RunID: id}
		}
	}
	return rows.Err()
}
