package state

import (
	"context"
	"database/sql"
	"encoding/json/v2"
	"errors"
	"fmt"
	"slices"
	"sync/atomic"
	"time"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

type applyReceipt struct {
	Step      string `json:"step"`
	Status    string `json:"status"`
	Timestamp string `json:"timestamp"`
}

func applyTime() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
}

// Reserve enough room for both receipts before authorizing any work.
// All three receipt statuses have the same encoded length.
func checkReceiptCapacity(changes []planner.ComponentDecision) error {
	if len(changes) == 0 || len(changes) > maxReceipts/2 {
		return errors.New("invalid number of volume changes")
	}
	size := 1 // opening bracket, then one delimiter per receipt
	stamp := applyTime()
	for _, change := range changes {
		record, err := json.Marshal(applyReceipt{change.ID, "pending", stamp})
		size += 2 * (len(record) + 1)
		if err != nil || size > maxReceiptBytes {
			return errors.New("volume receipts would be unreadable")
		}
	}
	return nil
}

type applyStep struct {
	claim  ApplyClaim
	action planner.VolumeAction
}

// Release only the next approved action, and only after its intent
// is durable. Copies of the same claim compete for the same receipt prefix.
func (c ApplyClaim) begin(ctx context.Context, edit *bindingEdit) (applyStep, error) {
	if c.db == nil || len(c.remaining) == 0 {
		return applyStep{}, errors.New("missing apply claim")
	}
	action, ok := c.remaining[0].Decision.Action()
	if !ok {
		return applyStep{}, errors.New("missing approved volume change")
	}
	if err := c.record(ctx, "pending", "running", nil, edit); err != nil {
		return applyStep{}, err
	}
	return applyStep{claim: c, action: action}, nil
}

// Abort can only stop between steps. A partial apply requires a fresh plan.
func (c ApplyClaim) Abort(ctx context.Context) error {
	if c.db == nil {
		return errors.New("missing apply claim")
	}
	return c.record(ctx, "", c.failureStatus(), nil, nil)
}

func (c ApplyClaim) failureStatus() string {
	// A prior pending/success pair proves some work already happened.
	// A plain failure would let both runtimes replay that change.
	if len(c.receipts) >= 2 {
		return "pending"
	}
	return "failed"
}

type applyOutcome string

const (
	applySucceeded   applyOutcome = "succeeded"
	applyNoEffect    applyOutcome = "no_effect"   // confirmed no effect for this action
	applyInterrupted applyOutcome = "interrupted" // effect unknown
)

// Return a new claim only when another approved change remains.
// The last receipt and the terminal run status commit together.
func (s applyStep) finish(ctx context.Context, outcome applyOutcome, edit *bindingEdit) (*ApplyClaim, error) {
	c := s.claim
	if c.db == nil {
		return nil, errors.New("missing apply step")
	}
	switch outcome {
	case applyInterrupted:
		return nil, c.record(ctx, "", "failed", new(interruptedApply), edit)
	case applyNoEffect:
		return nil, c.record(ctx, "failure", c.failureStatus(), nil, edit)
	case applySucceeded:
		if len(c.remaining) == 1 {
			return nil, c.record(ctx, "success", "succeeded", nil, edit)
		}
		if err := c.record(ctx, "success", "running", nil, edit); err != nil {
			return nil, err
		}
		c.remaining = c.remaining[1:]
		return &c, nil
	default:
		return nil, errors.New("invalid apply outcome")
	}
}

func (c *ApplyClaim) record(ctx context.Context, event, status string, message *string, edit *bindingEdit) error {
	before, err := json.Marshal(c.receipts)
	if err != nil {
		return fmt.Errorf("encode previous receipts: %w", err)
	}
	now := applyTime()
	last := c.started
	if n := len(c.receipts); n > 0 {
		last = c.receipts[n-1].Timestamp
	}
	if now < last {
		return errors.New("clock moved backwards during apply")
	}
	var completed *string
	if status != "running" {
		completed = &now
	}
	if event != "" {
		c.receipts = append(slices.Clip(c.receipts), applyReceipt{c.remaining[0].ID, event, now})
	}
	after, err := json.Marshal(c.receipts)
	if err != nil {
		return fmt.Errorf("encode apply receipts: %w", err)
	}
	// Even if a damaged database loses the last receipt, copies of a
	// consumed claim must never release the same action again.
	if !c.spent.CompareAndSwap(false, true) {
		return errors.New("apply step already consumed")
	}
	err = c.store(ctx, applyUpdate{before: string(before), after: string(after), status: status,
		completed: completed, message: message, event: event, edit: edit})
	if err != nil {
		c.spent.Store(false)
		return err
	}
	c.spent = new(atomic.Bool)
	return nil
}

type applyUpdate struct {
	before, after, status string
	completed, message    *string
	event                 string
	recovery              *applyDocument
	edit                  *bindingEdit
}

func (c applyAttempt) store(ctx context.Context, u applyUpdate) error {
	tx, err := c.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin apply receipt: %w", err)
	}
	defer tx.Rollback()
	if u.recovery != nil {
		if err := c.checkRecoveryPlan(ctx, tx, *u.recovery); err != nil {
			return err
		}
	}
	result, err := tx.ExecContext(ctx, `
		UPDATE runs SET status = ?, completed_at = ?, error = ?, receipts = ?
		WHERE id = ? AND project_id = ? AND environment_id = ? AND type = 'apply'
		  AND status = 'running' AND completed_at IS NULL AND error IS NULL
		  AND plan = ? AND started_at = ? AND receipts = ?`,
		u.status, u.completed, u.message, u.after, c.id, c.scope.ProjectID, c.scope.EnvironmentID,
		c.document, c.started, u.before)
	if err != nil {
		return fmt.Errorf("record apply step: %w", err)
	}
	if n, err := result.RowsAffected(); err != nil || n != 1 {
		return errors.New("apply claim lost or step already recorded")
	}
	if u.edit != nil {
		if !u.edit.publish && u.edit.spec == "" {
			if err := u.edit.settleIntent(ctx, tx, c.scope); err != nil {
				return err
			}
		}
		if c.checkout != nil {
			if err := c.checkout.checkpoint(ctx, tx, u.edit); err != nil {
				return err
			}
		} else if err := u.edit.store(ctx, tx, c.scope); err != nil {
			return err
		}
	}
	// Starting work and accepting success require the same reviewed plan.
	// Evidence of an interrupted write must survive a later plan change.
	reviewed := u.edit != nil && u.edit.spec != ""
	if u.event == "pending" || u.event == "success" || reviewed {
		plan, err := savedVolumePlan(ctx, tx, c.scope)
		if err != nil {
			return err
		}
		if (u.event == "pending" || reviewed && u.edit.publish) && c.browser {
			if err := recheckConsent(ctx, tx, c.scope, plan); err != nil {
				return err
			}
		}
	}
	if err := c.verifyStored(ctx, tx, u); err != nil {
		return err
	}
	return tx.Commit()
}

func (c applyAttempt) verifyStored(ctx context.Context, tx *sql.Tx, u applyUpdate) error {
	var stored bool
	err := tx.QueryRowContext(ctx, `
		SELECT EXISTS(SELECT 1 FROM runs WHERE id = ? AND project_id = ? AND environment_id = ?
		  AND type = 'apply' AND plan = ? AND started_at = ? AND receipts = ?
		  AND status = ? AND completed_at IS ? AND error IS ?)`,
		c.id, c.scope.ProjectID, c.scope.EnvironmentID, c.document, c.started, u.after,
		u.status, u.completed, u.message).Scan(&stored)
	if err != nil || !stored {
		return errors.New("apply step was not stored with its original owner")
	}
	return nil
}
