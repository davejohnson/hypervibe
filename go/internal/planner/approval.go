package planner

import (
	"context"
	"crypto/sha256"
	"errors"
	"slices"
	"strings"
)

// VolumePlan keeps the complete ordered result, including no-ops and blockers.
// Reports and review screens get copies, never the backing dependency lists.
type VolumePlan struct {
	steps []ComponentDecision
}

func (p VolumePlan) Steps() []ComponentDecision {
	steps := slices.Clone(p.steps)
	for i := range steps {
		steps[i].DependsOn = slices.Clone(steps[i].DependsOn)
	}
	return steps
}

// ReviewScope comes from the saved run and resolved account. The local
// project and environment IDs are distinct from provider-native targets.
type ReviewScope struct {
	PlanID, ProjectID, EnvironmentID, AccountID string
	SpecRevision                                int64
	StateRevision                               string
	// The trusted review reader binds the exact persisted plan bytes,
	// including fields outside the planner's public action summary.
	SavedPlanHash [sha256.Size]byte
}

type VolumeReview struct {
	scope   ReviewScope
	plan    VolumePlan
	browser bool
}

// Review accepts only complete planner output. A display or a subset of
// actions cannot be used to construct the artifact that approval covers.
func (p VolumePlan) Review(scope ReviewScope) (VolumeReview, error) {
	for _, id := range []string{scope.PlanID, scope.ProjectID, scope.EnvironmentID, scope.AccountID, scope.StateRevision} {
		if strings.TrimSpace(id) == "" {
			return VolumeReview{}, errors.New("incomplete volume review scope")
		}
	}
	if scope.SpecRevision < 1 || scope.SavedPlanHash == ([sha256.Size]byte{}) || len(p.steps) == 0 {
		return VolumeReview{}, errors.New("volume review requires a saved spec and a plan")
	}
	for _, step := range p.steps {
		action, ok := step.Decision.Action()
		if !ok {
			return VolumeReview{}, errors.New("resolve blocked volume actions before review")
		}
		if action.Operation != NoopVolume && !action.RequiresConfirm {
			return VolumeReview{}, errors.New("volume change lacks a confirmation requirement")
		}
	}
	return VolumeReview{scope: scope, plan: p}, nil
}

func (r VolumeReview) Confirmations() []string {
	var ids []string
	for _, step := range r.plan.steps {
		if step.Decision.action.Operation != NoopVolume {
			ids = append(ids, step.ID)
		}
	}
	return ids
}

// ReadVolumeApproval is a trusted read of the original owner-approved
// review and its confirmations. Only the lookup key goes to the reader.
type ReadVolumeApproval func(context.Context, ReviewScope) (VolumeReview, []string, error)

type ApprovedVolumePlan struct {
	review VolumeReview
}

// ReservationScope is unavailable for a rejected review or a no-op.
func (a ApprovedVolumePlan) ReservationScope() (ReviewScope, bool) {
	return a.review.scope, len(a.review.plan.steps) != 0
}

// Browser consent expires after one attempt, even on a confirmed no-effect failure.
func (a ApprovedVolumePlan) RequiresBrowserApproval() bool { return a.review.browser }

// Changes never includes prerequisites that need no work. A zero-value
// approval carries no work even if a caller ignores an error.
func (a ApprovedVolumePlan) Changes() []ComponentDecision {
	return slices.DeleteFunc(a.review.plan.Steps(), func(step ComponentDecision) bool {
		return step.Decision.action.Operation == NoopVolume
	})
}

// BoundComponents preserves the evidence needed to resume a partial mount.
// A shared prerequisite without a retained identity confers no ownership.
func (a ApprovedVolumePlan) BoundComponents() []VolumeAction {
	var bound []VolumeAction
	for _, step := range a.review.plan.steps {
		action := step.Decision.action
		if action.Operation == NoopVolume && action.Target.Component != "" && action.ExternalID != "" {
			bound = append(bound, action)
		}
	}
	return bound
}

// CheckApproval compares fresh evidence with the entire approved artifact.
// Only the original plan can be returned, never a regenerated substitute.
func (p VolumePlan) CheckApproval(ctx context.Context, current ReviewScope, read ReadVolumeApproval) (ApprovedVolumePlan, error) {
	if err := ctx.Err(); err != nil {
		return ApprovedVolumePlan{}, err
	}
	r, err := p.Review(current)
	if err != nil {
		return ApprovedVolumePlan{}, err
	}
	required := r.Confirmations()
	if len(required) == 0 {
		return ApprovedVolumePlan{}, nil
	}
	if read == nil {
		return ApprovedVolumePlan{}, errors.New("missing volume approval source")
	}
	saved, confirmed, err := read(ctx, current)
	if err != nil {
		return ApprovedVolumePlan{}, errors.New("could not verify volume approval")
	}
	if err := ctx.Err(); err != nil {
		return ApprovedVolumePlan{}, err
	}
	if saved.scope != r.scope || !slices.EqualFunc(saved.plan.steps, r.plan.steps, sameStep) {
		return ApprovedVolumePlan{}, errors.New("volume plan changed or approval missing")
	}
	confirmed = slices.Clone(confirmed)
	slices.Sort(confirmed)
	slices.Sort(required)
	if !slices.Equal(confirmed, required) {
		return ApprovedVolumePlan{}, errors.New("volume confirmations do not match the reviewed changes")
	}
	return ApprovedVolumePlan{review: saved}, nil
}

func sameStep(a, b ComponentDecision) bool {
	// Comparing the full decision includes scope, observed identity, cost
	// flags and description, even if the action ID stays the same.
	return a.ID == b.ID && a.Decision == b.Decision && slices.Equal(a.DependsOn, b.DependsOn)
}
