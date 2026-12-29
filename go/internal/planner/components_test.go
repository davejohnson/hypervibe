package planner_test

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

type componentReplay struct {
	Name       string
	Target     planner.VolumeTarget
	Components []planner.VolumeComponent
	Bindings   map[string]planner.VolumeBinding
	Reads      map[string]volumeRead
	want       string
}

func stagedMount() componentReplay {
	return componentReplay{
		Target: mount(),
		Components: []planner.VolumeComponent{
			{Key: "permissions", DependsOn: []string{"attachment"}, Operation: planner.UpdateVolume, Billable: new(false), Description: "Configure permissions"},
			{Key: "attachment", DependsOn: []string{"network", "filesystem"}, Operation: planner.UpdateVolume, Billable: new(false), Description: "Attach storage"},
			{Key: "filesystem", DependsOn: []string{}, Operation: planner.CreateVolume, Billable: new(true), Description: "Create storage"},
			{Key: "network", DependsOn: []string{}, Operation: planner.UpdateVolume, Billable: new(false), Description: "Enable networking", SharedPrerequisite: true},
		},
		Bindings: map[string]planner.VolumeBinding{
			"filesystem": {State: planner.Unbound}, "network": {State: planner.Unbound},
			"attachment": {State: planner.Unbound}, "permissions": {State: planner.Unbound},
		},
		Reads: map[string]volumeRead{
			"network": present("shared"), "filesystem": {State: "absent"},
			"attachment": {State: "absent"}, "permissions": {State: "absent"},
		},
	}
}

func present(id string) volumeRead {
	return volumeRead{State: "present", ExternalID: id, VolumeStatus: planner.VolumeStatus{PendingDeletion: new(false)}}
}

func (r componentReplay) retain(key string, state planner.BindingState, id string) {
	scope := r.Target
	scope.Component = key
	r.Bindings[key] = planner.VolumeBinding{State: state, Target: scope, ExternalID: id}
}

func componentReplays() []componentReplay {
	var cases []componentReplay
	add := func(name, want string, state planner.BindingState, read volumeRead) *componentReplay {
		r := stagedMount()
		r.Name, r.want = name, want
		switch state {
		case planner.Creating:
			r.retain("filesystem", state, "")
		case planner.Bound, planner.Identified:
			r.retain("filesystem", state, "disk")
		}
		r.Reads["filesystem"] = read
		cases = append(cases, r)
		return &cases[len(cases)-1]
	}
	const blocked = "filesystem:blocked network:noop"
	const roots = "filesystem:noop network:noop "
	absent := volumeRead{State: "absent"}
	disk := present("disk")
	add("first plan", "filesystem:create network:noop", planner.Unbound, absent)
	add("provider timeout", blocked, planner.Unbound, volumeRead{State: "timeout"})
	independent := add("independent work", "filesystem:create network:blocked", planner.Unbound, absent)
	independent.Reads["network"] = volumeRead{State: "denied"}
	add("unowned disk", blocked, planner.Unbound, disk)
	add("lost response", blocked, planner.Creating, absent)
	add("missing retained disk", blocked, planner.Bound, absent)
	add("replacement disk", blocked, planner.Bound, present("replacement"))
	pending := disk
	pending.Ready = new(false)
	add("allocated only", blocked, planner.Bound, pending)
	deleting := disk
	deleting.PendingDeletion = new(true)
	add("deleting", blocked, planner.Bound, deleting)
	add("local recovery", "filesystem:finalize network:noop", planner.Identified, disk)
	add("fresh verification", roots+"attachment:update", planner.Bound, disk)
	r := add("other parent missing", "filesystem:noop network:update", planner.Bound, disk)
	r.Reads["network"] = absent
	r = add("shared identity changed", "filesystem:noop network:blocked", planner.Bound, disk)
	r.retain("network", planner.Bound, "previous")
	r = add("attachment unknown", roots+"attachment:blocked", planner.Bound, disk)
	r.Reads["attachment"] = volumeRead{State: "unknown"}
	r = add("attachment verified", roots+"attachment:noop permissions:update", planner.Bound, disk)
	r.retain("attachment", planner.Bound, "link")
	r.Reads["attachment"] = present("link")
	r = add("converged", roots+"attachment:noop permissions:noop", planner.Bound, disk)
	r.retain("attachment", planner.Bound, "link")
	r.Reads["attachment"] = present("link")
	r.retain("permissions", planner.Bound, "policy")
	r.Reads["permissions"] = present("policy")
	return cases
}

func (r componentReplay) run(t *testing.T) (planner.VolumePlan, []string) {
	t.Helper()
	var reads []string
	decisions, err := planner.PlanVolumeComponents(t.Context(), "web", r.Target, r.Components, r.Bindings,
		func(_ context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
			key := target.Component
			reads = append(reads, key)
			scope := r.Target
			scope.Component = key
			if scope != target || id != r.Bindings[key].ExternalID {
				t.Fatalf("%s: wrong lookup for %+v, %q", r.Name, target, id)
			}
			return r.Reads[key].observe(t, target)
		})
	if err != nil {
		t.Fatal(err)
	}
	return decisions, reads
}

func TestVolumeDependencies(t *testing.T) {
	for _, r := range componentReplays() {
		t.Run(r.Name, func(t *testing.T) {
			plan, reads := r.run(t)
			var got, wantReads []string
			for _, d := range plan.Steps() {
				key := strings.TrimPrefix(d.ID, "volume:web:")
				operation := "blocked"
				if action, ok := d.Decision.Action(); ok {
					if action.ID != d.ID || action.Target.Component != key {
						t.Fatalf("wrong action for %s: %+v", d.ID, action)
					}
					operation = string(action.Operation)
				} else {
					checkBlocked(t, d.Decision)
				}
				got = append(got, key+":"+operation)
			}
			for _, expected := range strings.Fields(r.want) {
				key, _, _ := strings.Cut(expected, ":")
				wantReads = append(wantReads, key)
			}
			if strings.Join(got, " ") != r.want || !slices.Equal(reads, wantReads) {
				t.Fatalf("got %v with reads %v, want %s with reads %v", got, reads, r.want, wantReads)
			}
		})
	}
}

func TestInvalidGraphStopsBeforeAnyRead(t *testing.T) {
	for name, change := range map[string]func(componentReplay){
		"duplicate key":         func(r componentReplay) { r.Components[0].Key = "attachment" },
		"missing parent":        func(r componentReplay) { r.Components[0].DependsOn = []string{"missing"} },
		"cycle after root":      func(r componentReplay) { r.Components[1].DependsOn = []string{"permissions"} },
		"duplicate edge":        func(r componentReplay) { r.Components[1].DependsOn = []string{"network", "network"} },
		"missing edges":         func(r componentReplay) { r.Components[0].DependsOn = nil },
		"missing pricing":       func(r componentReplay) { r.Components[0].Billable = nil },
		"shared create":         func(r componentReplay) { r.Components[2].SharedPrerequisite = true },
		"unknown operation":     func(r componentReplay) { r.Components[0].Operation = "replace" },
		"missing binding state": func(r componentReplay) { delete(r.Bindings, "permissions") },
		"orphan binding":        func(r componentReplay) { r.retain("removed", planner.Bound, "orphan") },
		"wrong scope": func(r componentReplay) {
			r.Bindings["attachment"] = planner.VolumeBinding{State: planner.Bound, Target: mount(), ExternalID: "disk"}
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := stagedMount()
			change(r)
			got, err := planner.PlanVolumeComponents(t.Context(), "web", r.Target, r.Components, r.Bindings,
				func(context.Context, planner.VolumeTarget, string) (planner.VolumeObservation, error) {
					t.Fatal("read before validating entire graph")
					return planner.VolumeObservation{}, nil
				})
			if err == nil || len(got.Steps()) != 0 {
				t.Fatalf("got %v, %v for invalid graph", got, err)
			}
		})
	}
}

func TestCancelledGraphDiscardsEarlierProposals(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	r := stagedMount()
	got, err := planner.PlanVolumeComponents(ctx, "web", r.Target, r.Components, r.Bindings,
		func(_ context.Context, target planner.VolumeTarget, _ string) (planner.VolumeObservation, error) {
			if target.Component == "network" {
				cancel()
			}
			return target.Absent(), nil
		})
	if !errors.Is(err, context.Canceled) || len(got.Steps()) != 0 {
		t.Fatalf("got %v, %v after cancellation", got, err)
	}
}

func TestComponentObservationCannotUnlockAnotherComponent(t *testing.T) {
	r := stagedMount()
	r.retain("filesystem", planner.Bound, "disk")
	got, err := planner.PlanVolumeComponents(t.Context(), "web", r.Target, r.Components, r.Bindings,
		func(_ context.Context, target planner.VolumeTarget, _ string) (planner.VolumeObservation, error) {
			if target.Component == "filesystem" {
				target.Component = "network"
				return present("disk").observe(t, target)
			}
			if target.Component != "network" {
				t.Fatalf("observed %s without a verified disk", target.Component)
			}
			return present("shared").observe(t, target)
		})
	if err != nil || len(got.Steps()) != 2 {
		t.Fatalf("got %v, %v for cross-component evidence", got, err)
	}
	checkBlocked(t, got.Steps()[0].Decision)
}

func TestSharedPrerequisiteNeedsCompleteEvidence(t *testing.T) {
	for name, read := range map[string]volumeRead{
		"blank identity":          present(" "),
		"missing deletion status": {State: "present", ExternalID: "shared"},
	} {
		t.Run(name, func(t *testing.T) {
			r := stagedMount()
			r.retain("filesystem", planner.Bound, "disk")
			r.Reads["filesystem"] = present("disk")
			r.Reads["network"] = read
			plan, reads := r.run(t)
			got := plan.Steps()
			if len(got) != 2 || !slices.Equal(reads, []string{"filesystem", "network"}) {
				t.Fatalf("expected only the two prerequisites, got %v with reads %v", got, reads)
			}
			checkBlocked(t, got[1].Decision)
		})
	}
}
