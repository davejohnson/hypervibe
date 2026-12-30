// Package planner compares desired resources with provider observations.
// It cannot grant approvals, apply changes or write bindings.
package planner

import (
	"context"
	"strings"
)

// VolumeTarget is the resolved scope for one service mount. Component is
// empty for a single disk and part of the lookup identity for staged mounts.
type VolumeTarget struct {
	Provider, ProjectID, EnvironmentID, ServiceID, MountPath string
	Component                                                string
}

type BindingState string

const (
	// Explicitly unbound is different from a missing or unreadable binding.
	Unbound    BindingState = "unbound"
	Creating   BindingState = "creating"
	Identified BindingState = "identified"
	Bound      BindingState = "bound"
)

type VolumeBinding struct {
	State      BindingState
	Target     VolumeTarget
	ExternalID string
}

// ObserveVolume is the only capability needed to plan. An adapter must
// confirm absence in this scope before returning target.Absent().
type ObserveVolume func(ctx context.Context, target VolumeTarget, externalID string) (VolumeObservation, error)

type VolumeObservation struct {
	target     VolumeTarget
	absent     bool
	externalID string
	ready      bool
}

func (t VolumeTarget) Absent() VolumeObservation {
	return VolumeObservation{target: t, absent: true}
}

type VolumeStatus struct {
	// Providers may omit readiness, but must report deletion status.
	Ready, PendingDeletion *bool
}

func (t VolumeTarget) Present(externalID string, status VolumeStatus) VolumeObservation {
	ready := status.PendingDeletion != nil && !*status.PendingDeletion && (status.Ready == nil || *status.Ready)
	return VolumeObservation{target: t, externalID: externalID, ready: ready}
}

// Confirms requires positive absence for an empty ID and a ready attachment
// for a retained ID. An unknown observation proves neither.
func (v VolumeObservation) Confirms(target VolumeTarget, externalID string) bool {
	if v.target != target {
		return false
	}
	if externalID == "" {
		return v.absent
	}
	return v.ready && v.externalID == externalID && strings.TrimSpace(externalID) != ""
}

type VolumeOperation string

const (
	CreateVolume   VolumeOperation = "create"
	UpdateVolume   VolumeOperation = "update"
	FinalizeVolume VolumeOperation = "finalize"
	NoopVolume     VolumeOperation = "noop"
)

// VolumeAction describes a proposal for review. Finalize records a previously
// acknowledged identity locally and must never issue another provider create.
type VolumeAction struct {
	ID              string
	ServiceName     string
	Description     string
	Target          VolumeTarget
	ExternalID      string
	Operation       VolumeOperation
	RequiresConfirm bool
	DataBearing     bool
	Billable        bool
}

type VolumeDecision struct {
	action VolumeAction
	// A shared prerequisite's identity matters to review even when we do
	// not own it and must not include it as a retained ID in the action.
	observedID string
}

// A blocked decision, including the zero value, contains no proposed action.
func (d VolumeDecision) Action() (VolumeAction, bool) {
	return d.action, d.action.Operation != ""
}

func (d VolumeDecision) Blocker() string {
	if _, ok := d.Action(); !ok {
		return "service_volume_not_converged"
	}
	return ""
}

func (t VolumeTarget) validMount(name string) bool {
	for _, value := range []string{name, t.Provider, t.ProjectID, t.EnvironmentID, t.ServiceID, t.MountPath} {
		if strings.TrimSpace(value) == "" {
			return false
		}
	}
	return t.Component == ""
}

func (b VolumeBinding) validFor(target VolumeTarget) bool {
	switch b.State {
	case Unbound:
		return b.Target == (VolumeTarget{}) && b.ExternalID == ""
	case Creating:
		return b.Target == target && b.ExternalID == ""
	case Bound, Identified:
		return b.Target == target && strings.TrimSpace(b.ExternalID) != ""
	default:
		return false
	}
}

// PlanVolume requires an existing service and a desired mount. A retained
// identity can only be verified or finalized, never replaced or adopted.
func PlanVolume(ctx context.Context, name string, target VolumeTarget, binding VolumeBinding, observe ObserveVolume) VolumePlan {
	id := "volume:" + name
	step := ComponentDecision{ID: id}
	if !target.validMount(name) || !binding.validFor(target) || binding.State == Creating {
		return VolumePlan{steps: []ComponentDecision{step}}
	}
	step.Decision = planVolume(ctx, VolumeAction{ID: id, ServiceName: name, Target: target, Operation: CreateVolume, Billable: true}, binding, false, observe)
	return VolumePlan{steps: []ComponentDecision{step}}
}

func planVolume(ctx context.Context, action VolumeAction, binding VolumeBinding, shared bool, observe ObserveVolume) VolumeDecision {
	if observe == nil || ctx.Err() != nil {
		return VolumeDecision{}
	}
	live, err := observe(ctx, action.Target, binding.ExternalID)
	if err != nil || ctx.Err() != nil || binding.State == Creating {
		return VolumeDecision{}
	}

	sharedPresent := binding.State == Unbound && shared && live.externalID != "" && live.Confirms(action.Target, live.externalID)
	if !sharedPresent && !live.Confirms(action.Target, binding.ExternalID) {
		return VolumeDecision{}
	}
	return VolumeDecision{action: bindingAction(action, binding, sharedPresent), observedID: live.externalID}
}

func bindingAction(action VolumeAction, binding VolumeBinding, sharedPresent bool) VolumeAction {
	action.ExternalID = binding.ExternalID
	switch {
	case sharedPresent:
		// An existing shared prerequisite grants no ownership.
		action.Operation = NoopVolume
	case binding.State == Unbound:
		// Keep the registered operation for an absent resource.
	case binding.State == Identified:
		action.Operation = FinalizeVolume
		if action.Target.Component == "" {
			action.Billable = false
		} else {
			action.Description = finalizeComponent
		}
	case binding.State == Bound:
		action.Operation = NoopVolume
		if action.Target.Component != "" {
			action.Description = boundComponent
		}
	default:
		return VolumeAction{}
	}
	action.RequiresConfirm = action.Operation != NoopVolume
	action.DataBearing = action.RequiresConfirm
	action.Billable = action.Billable && action.RequiresConfirm
	return action
}
