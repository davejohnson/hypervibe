package planner_test

import (
	"context"
	"errors"
	"testing"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

type volumeRead struct {
	State      string
	ExternalID string
	planner.VolumeStatus
}

type replay struct {
	Name    string
	Target  planner.VolumeTarget
	Binding planner.VolumeBinding
	Read    volumeRead
	want    planner.VolumeAction
}

func mount() planner.VolumeTarget {
	return planner.VolumeTarget{
		Provider: "fixture", ProjectID: "project-1", EnvironmentID: "staging-2",
		ServiceID: "service-3", MountPath: "/data",
	}
}

func volumeReplays() []replay {
	target := mount()
	unbound := planner.VolumeBinding{State: planner.Unbound}
	creating := planner.VolumeBinding{State: planner.Creating, Target: target}
	identified := planner.VolumeBinding{State: planner.Identified, Target: target, ExternalID: "disk-4"}
	bound := planner.VolumeBinding{State: planner.Bound, Target: target, ExternalID: "disk-4"}
	moved := bound
	moved.Target.EnvironmentID = "production-2"
	missing := target
	missing.ServiceID = ""

	absent := volumeRead{State: "absent"}
	ready := volumeRead{State: "present", ExternalID: "disk-4", VolumeStatus: planner.VolumeStatus{Ready: new(true), PendingDeletion: new(false)}}
	implicit := ready
	implicit.Ready = nil
	other := ready
	other.ExternalID = "disk-5"
	pending := ready
	pending.Ready = new(false)
	deleting := ready
	deleting.PendingDeletion = new(true)

	block := planner.VolumeAction{}
	create := planner.VolumeAction{ID: "volume:web", ServiceName: "web", Target: target, Operation: planner.CreateVolume, RequiresConfirm: true, DataBearing: true, Billable: true}
	finalize := planner.VolumeAction{ID: "volume:web", ServiceName: "web", Target: target, ExternalID: "disk-4", Operation: planner.FinalizeVolume, RequiresConfirm: true, DataBearing: true}
	noop := planner.VolumeAction{ID: "volume:web", ServiceName: "web", Target: target, ExternalID: "disk-4", Operation: planner.NoopVolume}
	return []replay{
		{"confirmed absence", target, unbound, absent, create},
		{"timeout", target, unbound, volumeRead{State: "timeout"}, block},
		{"permission denied", target, unbound, volumeRead{State: "denied"}, block},
		{"incomplete read", target, unbound, volumeRead{State: "unknown"}, block},
		{"missing service", missing, unbound, absent, block},
		{"unowned disk", target, unbound, ready, block},
		{"unresolved write", target, creating, absent, block},
		{"unacknowledged disk", target, creating, ready, block},
		{"acknowledged disk", target, identified, ready, finalize},
		{"missing acknowledged disk", target, identified, absent, block},
		{"converged", target, bound, ready, noop},
		{"optional readiness omitted", target, bound, implicit, noop},
		{"missing retained disk", target, bound, absent, block},
		{"different disk", target, bound, other, block},
		{"wrong environment", target, moved, ready, block},
		{"not ready", target, bound, pending, block},
		{"deleting", target, bound, deleting, block},
	}
}

func (r replay) run(t *testing.T) planner.VolumePlan {
	t.Helper()
	reads := 0
	return planner.PlanVolume(t.Context(), "web", r.Target, r.Binding, func(_ context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
		reads++
		if reads != 1 || target != r.Target || id != r.Binding.ExternalID || target.ServiceID == "" ||
			(r.Binding.State != planner.Unbound && r.Binding.Target != target) {
			t.Fatalf("%s: unexpected lookup #%d for %+v, %q", r.Name, reads, target, id)
		}
		return r.Read.observe(t, target)
	})
}

func (r volumeRead) observe(t *testing.T, target planner.VolumeTarget) (planner.VolumeObservation, error) {
	t.Helper()
	switch r.State {
	case "timeout":
		return planner.VolumeObservation{}, context.DeadlineExceeded
	case "denied":
		return planner.VolumeObservation{}, errors.New("permission denied")
	case "unknown":
		return planner.VolumeObservation{}, nil
	case "absent":
		return target.Absent(), nil
	case "present":
		return target.Present(r.ExternalID, r.VolumeStatus), nil
	default:
		t.Fatalf("invalid replay %q", r.State)
		return planner.VolumeObservation{}, nil
	}
}

func singleDecision(t *testing.T, plan planner.VolumePlan) planner.VolumeDecision {
	t.Helper()
	steps := plan.Steps()
	if len(steps) != 1 || steps[0].ID != "volume:web" {
		t.Fatalf("expected one web volume, got %v", steps)
	}
	return steps[0].Decision
}

func checkBlockedPlan(t *testing.T, plan planner.VolumePlan) {
	t.Helper()
	checkBlocked(t, singleDecision(t, plan))
}

func checkBlocked(t *testing.T, decision planner.VolumeDecision) {
	t.Helper()
	if action, ok := decision.Action(); ok || action != (planner.VolumeAction{}) || decision.Blocker() != "service_volume_not_converged" {
		t.Fatalf("want blocker and no action, got %+v", decision)
	}
}

func TestPlanVolume(t *testing.T) {
	for _, r := range volumeReplays() {
		t.Run(r.Name, func(t *testing.T) {
			got := singleDecision(t, r.run(t))
			if r.want == (planner.VolumeAction{}) {
				checkBlocked(t, got)
			} else if action, ok := got.Action(); !ok || action != r.want || got.Blocker() != "" {
				t.Fatalf("got %+v, want %+v", got, r.want)
			}
		})
	}
}

func TestVolumeRequiresScopedEvidence(t *testing.T) {
	target := mount()
	unbound := planner.VolumeBinding{State: planner.Unbound}
	checkBlocked(t, planner.VolumeDecision{})
	checkBlockedPlan(t, planner.PlanVolume(t.Context(), "web", target, unbound, nil))

	for _, field := range []string{"provider", "project", "environment", "service", "mount"} {
		t.Run(field, func(t *testing.T) {
			other := target
			switch field {
			case "provider":
				other.Provider = "other"
			case "project":
				other.ProjectID = "other"
			case "environment":
				other.EnvironmentID = "other"
			case "service":
				other.ServiceID = "other"
			case "mount":
				other.MountPath = "/other"
			}
			checkBlockedPlan(t, planner.PlanVolume(t.Context(), "web", target, unbound, func(context.Context, planner.VolumeTarget, string) (planner.VolumeObservation, error) {
				return other.Absent(), nil
			}))
		})
	}
}

func TestMissingDeletionStatusBlocksFinalization(t *testing.T) {
	binding := planner.VolumeBinding{State: planner.Identified, Target: mount(), ExternalID: "disk-4"}
	checkBlockedPlan(t, planner.PlanVolume(t.Context(), "web", mount(), binding, func(_ context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
		return target.Present(id, planner.VolumeStatus{Ready: new(true)}), nil
	}))
}

func TestVolumeRejectsInvalidBindingsBeforeLookup(t *testing.T) {
	for _, binding := range []planner.VolumeBinding{
		{}, {State: "unexpected"}, {State: planner.Unbound, ExternalID: "disk"},
		{State: planner.Unbound, Target: mount()}, {State: planner.Bound, Target: mount()},
		{State: planner.Identified, ExternalID: "disk"},
	} {
		checkBlockedPlan(t, planner.PlanVolume(t.Context(), "web", mount(), binding, func(context.Context, planner.VolumeTarget, string) (planner.VolumeObservation, error) {
			t.Fatalf("looked up malformed binding %+v", binding)
			return planner.VolumeObservation{}, nil
		}))
	}
}

func TestFailedOrCancelledReadOverridesAbsence(t *testing.T) {
	for _, failure := range []string{"partial result", "cancelled during read"} {
		t.Run(failure, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			checkBlockedPlan(t, planner.PlanVolume(ctx, "web", mount(), planner.VolumeBinding{State: planner.Unbound}, func(_ context.Context, target planner.VolumeTarget, _ string) (planner.VolumeObservation, error) {
				if failure == "partial result" {
					return target.Absent(), context.DeadlineExceeded
				}
				cancel()
				return target.Absent(), nil
			}))
		})
	}
}
