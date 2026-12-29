// Package planner compares desired resources with provider observations.
// It has no access to apply, approvals or binding writes.
package planner

import (
	"context"
	"strings"
)

// VolumeTarget is the resolved scope for a single, non-staged service mount.
type VolumeTarget struct {
	Provider, ProjectID, EnvironmentID, ServiceID, MountPath string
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

type VolumeOperation string

const (
	CreateVolume   VolumeOperation = "create"
	FinalizeVolume VolumeOperation = "finalize"
	NoopVolume     VolumeOperation = "noop"
)

// VolumeAction describes a proposal for review. Finalize records a previously
// acknowledged identity locally and must never issue another provider create.
type VolumeAction struct {
	ID              string
	Target          VolumeTarget
	ExternalID      string
	Operation       VolumeOperation
	RequiresConfirm bool
	DataBearing     bool
	Billable        bool
}

type VolumeDecision struct {
	action VolumeAction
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

// PlanVolume requires an existing service and a desired mount. A retained
// identity can only be verified or finalized, never replaced or adopted.
func PlanVolume(ctx context.Context, name string, target VolumeTarget, binding VolumeBinding, observe ObserveVolume) VolumeDecision {
	for _, value := range []string{name, target.Provider, target.ProjectID, target.EnvironmentID, target.ServiceID, target.MountPath} {
		if strings.TrimSpace(value) == "" {
			return VolumeDecision{}
		}
	}
	switch binding.State {
	case Unbound:
		if binding.Target != (VolumeTarget{}) || binding.ExternalID != "" {
			return VolumeDecision{}
		}
	case Bound, Identified:
		if binding.Target != target || strings.TrimSpace(binding.ExternalID) == "" {
			return VolumeDecision{}
		}
	default:
		// A creating marker means a write may already have happened.
		return VolumeDecision{}
	}
	if observe == nil || ctx.Err() != nil {
		return VolumeDecision{}
	}
	live, err := observe(ctx, target, binding.ExternalID)
	if err != nil || ctx.Err() != nil || live.target != target {
		return VolumeDecision{}
	}

	action := VolumeAction{ID: "volume:" + name, Target: target, ExternalID: binding.ExternalID}
	switch {
	case live.absent && binding.State == Unbound:
		action.Operation = CreateVolume
		action.Billable = true
	case !live.ready || live.externalID == "" || live.externalID != binding.ExternalID:
		return VolumeDecision{}
	case binding.State == Identified:
		action.Operation = FinalizeVolume
	case binding.State == Bound:
		action.Operation = NoopVolume
	default:
		return VolumeDecision{}
	}
	action.RequiresConfirm = action.Operation != NoopVolume
	action.DataBearing = action.RequiresConfirm
	return VolumeDecision{action: action}
}
