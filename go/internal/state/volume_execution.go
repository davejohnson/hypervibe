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
	// The provider must atomically require absence at the native target,
	// including for an unattached component. Leave nil if unsupported.
	// A read followed by an unconditional write cannot provide this guarantee.
	WriteIfAbsent func(context.Context, VolumeChange) (VolumeWrite, error)
}

// All operators compete on the same account and native target. RunID
// distinguishes the winning request and must never partition that target.
type VolumeAttempt struct {
	AccountID string
	Target    planner.VolumeTarget
	RunID     string
}

// Prerequisites maps each direct dependency's component key to the exact
// verified identity. The driver receives its own copy for this write.
type VolumeChange struct {
	planner.VolumeAction
	AccountID, RunID string
	Prerequisites    map[string]string
}

func (c VolumeChange) Attempt() VolumeAttempt {
	return VolumeAttempt{AccountID: c.AccountID, Target: c.Target, RunID: c.RunID}
}

// A provider may replay a prior result. Report the original attempt from
// the provider's evidence. Use the zero value when ownership is uncertain.
type VolumeWrite struct {
	attempt VolumeAttempt
	id      string
	refused bool
}

func (a VolumeAttempt) Acknowledged(id string) VolumeWrite {
	return VolumeWrite{attempt: a, id: id}
}

// Refused requires positive evidence that this attempt had no effect.
func (a VolumeAttempt) Refused() VolumeWrite {
	return VolumeWrite{attempt: a, refused: true}
}

// Execute consumes the reserved browser review in order. Each new step must
// still match the exact document saved by the preceding step.
func (c ApplyClaim) Execute(ctx context.Context, driver VolumeDriver) error {
	if c.db == nil || len(c.remaining) == 0 {
		return errors.New("missing volume apply claim")
	}
	first, ok := c.remaining[0].Decision.Action()
	if !ok || !c.browser || driver.AccountID != c.scope.AccountID || driver.Provider != first.Target.Provider || driver.Observe == nil {
		return c.stop(ctx, errors.New("expected a scoped driver and saved browser approval"))
	}
	// A recovery plan may combine a local finalization and a later write.
	for _, change := range c.remaining {
		action, ok := change.Decision.Action()
		if !ok || (driver.WriteIfAbsent == nil && action.Operation != planner.FinalizeVolume) {
			return c.stop(ctx, errors.New("driver cannot execute all reviewed changes"))
		}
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
	change := c.remaining[0]
	// Recheck the reviewed no-ops in dependency order. A successful write
	// in this attempt never adds a prerequisite to the reviewed set.
	ready := make(map[string]planner.VolumeAction, len(c.bound))
	for _, a := range c.bound {
		if !driver.confirms(ctx, a.Target, a.ExternalID) {
			return nil, c.stop(ctx, errors.New("retained volume component is no longer ready"))
		}
		ready[a.ID] = a
	}
	prerequisites := make(map[string]string, len(change.DependsOn))
	for _, id := range change.DependsOn {
		a, ok := ready[id]
		if !ok {
			return nil, c.stop(ctx, errors.New("missing reviewed volume prerequisite"))
		}
		prerequisites[a.Target.Component] = a.ExternalID
	}
	action, ok := change.Decision.Action()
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
		if c.checkout != nil {
			if err := c.checkout.scope.checkPublished(ctx); err != nil {
				return nil, c.stop(ctx, err)
			}
		}
	default:
		return nil, c.stop(ctx, errors.New("unsupported volume operation"))
	}
	step, err := c.begin(ctx, intent)
	if err != nil {
		return nil, c.stop(ctx, err)
	}
	id := action.ExternalID
	if action.Operation != planner.FinalizeVolume {
		if c.checkout != nil {
			if err := step.claim.record(ctx, "", "running", nil, &bindingEdit{publish: true, spec: m.spec}); err != nil {
				return nil, step.interrupt(ctx, err)
			}
		}
		id, err = step.write(ctx, driver, m, intent, prerequisites)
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
	next, err := step.complete(ctx, applySucceeded, bound)
	if err != nil {
		return nil, step.interrupt(ctx, err)
	}
	return next, nil
}

// A checkout success or confirmed refusal must not release this claim
// until the verified binding or the restored prior state is on disk.
func (s *applyStep) complete(ctx context.Context, outcome applyOutcome, edit *bindingEdit) (*ApplyClaim, error) {
	if s.claim.checkout != nil {
		if err := s.claim.record(ctx, "", "running", nil, edit); err != nil {
			return nil, err
		}
		if edit.concurrentEdit {
			return nil, errors.New("environment changed during volume dispatch")
		}
		edit = &bindingEdit{publish: true}
	}
	return s.finish(ctx, outcome, edit)
}

func (s applyStep) interrupt(ctx context.Context, cause error) error {
	local, cancel := settlement(ctx)
	defer cancel()
	_, err := s.finish(local, applyInterrupted, nil)
	return errors.Join(cause, ctx.Err(), err)
}

func (s *applyStep) refuse(ctx context.Context, intent *bindingEdit, cause error) error {
	local, cancel := settlement(ctx)
	defer cancel()
	restore := &bindingEdit{before: intent.after, after: intent.before}
	if _, err := s.complete(local, applyNoEffect, restore); err != nil {
		return s.interrupt(ctx, errors.Join(cause, err))
	}
	return errors.Join(cause, ctx.Err())
}

func (s *applyStep) write(ctx context.Context, driver VolumeDriver, m *volumeMount, intent *bindingEdit, prerequisites map[string]string) (string, error) {
	// The published branch can move while the intent is being saved.
	if s.claim.checkout != nil {
		if err := s.claim.checkDispatch(ctx); err != nil {
			return "", s.refuse(ctx, intent, err)
		}
	}
	if err := ctx.Err(); err != nil {
		return "", s.refuse(ctx, intent, err)
	}
	change := VolumeChange{VolumeAction: s.action, AccountID: s.claim.scope.AccountID, RunID: s.claim.id, Prerequisites: prerequisites}
	result, writeErr := driver.WriteIfAbsent(ctx, change)
	if result.attempt != change.Attempt() {
		return "", s.interrupt(ctx, errors.New("cannot confirm volume write ownership, inspect retained intent"))
	}
	if result.refused && writeErr == nil {
		return "", s.refuse(ctx, intent, errors.New("volume write was refused without effect"))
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
	if err == nil && s.claim.checkout != nil && !edit.concurrentEdit {
		err = s.claim.record(local, "", "running", nil, &bindingEdit{publish: true})
	}
	cancel()
	if err != nil {
		return "", s.interrupt(ctx, err)
	}
	if writeErr != nil || edit.concurrentEdit || !driver.confirms(ctx, s.action.Target, result.id) {
		return "", s.interrupt(ctx, errors.New("volume identity saved, re-plan to verify the attachment"))
	}
	return result.id, nil
}
