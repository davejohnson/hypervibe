package state

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

// VolumeDriver belongs to a single resolved account. A write can report an
// identity, but only a separate observation can establish success.
type VolumeDriver struct {
	Provider, AccountID string
	Observe             planner.ObserveVolume
	Write               func(context.Context, planner.VolumeAction) (VolumeWrite, error)
}

// The zero value means the effect is unknown. Only an explicit refusal
// before dispatch permits undoing a durable intent.
type VolumeWrite struct {
	id      string
	refused bool
}

func AcknowledgedVolume(id string) VolumeWrite { return VolumeWrite{id: id} }
func VolumeNotAttempted() VolumeWrite          { return VolumeWrite{refused: true} }

// Execute consumes the reserved browser review in order. Each new step must
// still match the exact document saved by the preceding step.
func (c ApplyClaim) Execute(ctx context.Context, driver VolumeDriver) error {
	if c.db == nil || len(c.remaining) == 0 {
		return errors.New("missing volume apply claim")
	}
	first, ok := c.remaining[0].Decision.Action()
	if !ok || !c.browser || driver.AccountID != c.scope.AccountID || driver.Provider != first.Target.Provider ||
		driver.Observe == nil || (first.Operation != planner.FinalizeVolume && driver.Write == nil) {
		return c.stop(ctx, errors.New("expected a scoped driver and saved browser approval"))
	}
	mount, err := c.readMount(ctx, first)
	if err != nil {
		return c.stop(ctx, err)
	}
	for {
		next, err := c.executeNext(ctx, driver, mount)
		if err != nil || next == nil {
			return err
		}
		c = *next
	}
}

// Once intent is durable, cancellation must stop external work without
// discarding an acknowledged identity or leaving a live owner's run open.
func settlement(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
}

func (c ApplyClaim) stop(ctx context.Context, cause error) error {
	local, cancel := settlement(ctx)
	defer cancel()
	return errors.Join(cause, ctx.Err(), c.Abort(local))
}

func (d VolumeDriver) confirms(ctx context.Context, target planner.VolumeTarget, id string) bool {
	if ctx.Err() != nil {
		return false
	}
	observation, err := d.Observe(ctx, target, id)
	return err == nil && ctx.Err() == nil && observation.Confirms(target, id)
}

func (c ApplyClaim) executeNext(ctx context.Context, driver VolumeDriver, m *volumeMount) (*ApplyClaim, error) {
	action, ok := c.remaining[0].Decision.Action()
	if !ok || !driver.confirms(ctx, action.Target, action.ExternalID) {
		return nil, c.stop(ctx, errors.New("volume observation no longer confirms the reviewed action"))
	}
	intent := &bindingEdit{before: m.document, after: m.document, spec: m.spec}
	switch action.Operation {
	case planner.CreateVolume, planner.UpdateVolume:
		var err error
		intent, err = m.advance(action.Target.Component, planner.Creating, "")
		if err != nil {
			return nil, c.stop(ctx, err)
		}
	case planner.FinalizeVolume:
		// Recheck the retained identity in the same transaction as the receipt.
	default:
		return nil, c.stop(ctx, errors.New("unsupported volume operation"))
	}
	step, err := c.begin(ctx, intent)
	if err != nil {
		return nil, c.stop(ctx, err)
	}
	id := action.ExternalID
	if action.Operation != planner.FinalizeVolume {
		id, err = step.write(ctx, driver, m, intent)
		if err != nil {
			return nil, err
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, step.interrupt(ctx, err)
	}
	bound, err := m.advance(action.Target.Component, planner.Bound, id)
	if err != nil {
		return nil, step.interrupt(ctx, err)
	}
	next, err := step.finish(ctx, applySucceeded, bound)
	if err != nil {
		return nil, step.interrupt(ctx, err)
	}
	return next, nil
}

func (s applyStep) interrupt(ctx context.Context, cause error) error {
	local, cancel := settlement(ctx)
	defer cancel()
	_, err := s.finish(local, applyInterrupted, nil)
	return errors.Join(cause, ctx.Err(), err)
}

func (s *applyStep) write(ctx context.Context, driver VolumeDriver, m *volumeMount, intent *bindingEdit) (string, error) {
	result := VolumeNotAttempted()
	var writeErr error
	if ctx.Err() == nil {
		result, writeErr = driver.Write(ctx, s.action)
	}
	if result.refused && writeErr == nil {
		local, cancel := settlement(ctx)
		defer cancel()
		restore := &bindingEdit{before: intent.after, after: intent.before}
		if _, err := s.finish(local, applyNoEffect, restore); err != nil {
			return "", s.interrupt(ctx, err)
		}
		return "", errors.Join(errors.New("volume write was not attempted"), ctx.Err())
	}
	if strings.TrimSpace(result.id) == "" {
		return "", s.interrupt(ctx, errors.New("unknown volume write outcome, inspect retained intent"))
	}
	edit, err := m.advance(s.action.Target.Component, planner.Identified, result.id)
	if err != nil {
		return "", s.interrupt(ctx, err)
	}
	// A revised spec cannot erase evidence of an already dispatched write.
	edit.spec = ""
	local, cancel := settlement(ctx)
	err = s.claim.record(local, "", "running", nil, edit)
	cancel()
	if err != nil {
		return "", s.interrupt(ctx, err)
	}
	if writeErr != nil || edit.concurrentEdit || !driver.confirms(ctx, s.action.Target, result.id) {
		return "", s.interrupt(ctx, errors.New("volume identity saved, re-plan to verify the attachment"))
	}
	return result.id, nil
}
