package planner

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"strings"
)

// VolumeComponent is a provider declaration. Roots must explicitly declare
// an empty dependency list. Omitting pricing must not imply free storage.
type VolumeComponent struct {
	Key, Description   string
	DependsOn          []string
	Operation          VolumeOperation
	Billable           *bool
	SharedPrerequisite bool
}

type ComponentDecision struct {
	ID        string
	DependsOn []string
	Decision  VolumeDecision
}

type componentStep struct {
	action    VolumeAction
	dependsOn []string
	binding   VolumeBinding
	shared    bool
}

// Browser reviews and fresh plans use the same labels for local recovery
// and for already verified components, independent of provider descriptions.
const (
	finalizeComponent = "Finalize the acknowledged component after exact observation; no provider mutation."
	boundComponent    = "Exact retained filesystem component verified (control plane only)."
)

func componentKeys() func(string) bool {
	pattern := regexp.MustCompile(`^[a-z][a-z0-9-]*$`)
	seen := make(map[string]bool)
	return func(key string) bool {
		if seen[key] || key == "constructor" || !pattern.MatchString(key) {
			return false
		}
		seen[key] = true
		return true
	}
}

// Validate the whole graph before any read. Resolve edges and snapshot
// bindings here so a provider callback cannot change a later step.
func volumeSteps(name string, target VolumeTarget, components []VolumeComponent, bindings map[string]VolumeBinding) ([]componentStep, error) {
	if !target.validMount(name) || len(components) == 0 || len(bindings) != len(components) {
		return nil, errors.New("expected one resolved mount and an explicit binding state for every component")
	}
	addKey := componentKeys()
	prefix := "volume:" + name + ":"
	steps := make([]componentStep, len(components))
	remaining := make([]int, len(components))
	children := make(map[string][]int)
	for i, c := range components {
		if !addKey(c.Key) || strings.TrimSpace(c.Description) == "" ||
			c.DependsOn == nil || c.Billable == nil || (c.Operation != CreateVolume && c.Operation != UpdateVolume) ||
			(c.SharedPrerequisite && c.Operation != UpdateVolume) {
			return nil, errors.New("invalid volume component declaration")
		}
		scope := target
		scope.Component = c.Key
		binding := bindings[c.Key]
		if !binding.validFor(scope) {
			return nil, errors.New("missing or mismatched volume component binding")
		}
		steps[i] = componentStep{
			action:  VolumeAction{ID: prefix + c.Key, ServiceName: name, Description: c.Description, Target: scope, Operation: c.Operation, Billable: *c.Billable},
			binding: binding, shared: c.SharedPrerequisite,
		}
		dependencies := make(map[string]bool)
		for _, parent := range c.DependsOn {
			if dependencies[parent] {
				return nil, errors.New("duplicate volume dependency")
			}
			dependencies[parent] = true
			children[parent] = append(children[parent], i)
			remaining[i]++
			steps[i].dependsOn = append(steps[i].dependsOn, prefix+parent)
		}
	}

	// Preserve declaration order within each layer, even for forward references.
	ordered := make([]componentStep, 0, len(steps))
	for len(ordered) < len(steps) {
		start := len(ordered)
		for i, count := range remaining {
			if count == 0 {
				ordered = append(ordered, steps[i])
				remaining[i] = -1
			}
		}
		if len(ordered) == start {
			return nil, errors.New("unknown or cyclic volume dependency")
		}
		for _, step := range ordered[start:] {
			for _, child := range children[step.action.Target.Component] {
				remaining[child]--
			}
		}
	}
	return ordered, nil
}

// ValidateVolumeComponents checks stored recovery evidence against the
// registered graph without observing or proposing any provider changes.
func ValidateVolumeComponents(name string, target VolumeTarget, components []VolumeComponent, bindings map[string]VolumeBinding) error {
	_, err := volumeSteps(name, target, components, bindings)
	return err
}

// CheckComponents compares every reachable declaration to the original
// review before any part of a checkout apply starts. It grants no authority
// to skip live confirmation of absence or readiness at dispatch.
func (a ApprovedVolumePlan) CheckComponents(name string, target VolumeTarget, components []VolumeComponent, bindings map[string]VolumeBinding) error {
	steps, err := volumeSteps(name, target, components, bindings)
	if err != nil {
		return err
	}
	reviewed := a.review.plan.steps
	ready := make(map[string]bool)
	mismatch := errors.New("volume declarations no longer match the approved steps")
	for _, step := range steps {
		if slices.ContainsFunc(step.dependsOn, func(id string) bool { return !ready[id] }) {
			continue
		}
		if len(reviewed) == 0 || step.binding.State == Creating || step.shared && step.binding.State == Unbound {
			return mismatch
		}
		want := reviewed[0]
		action, ok := want.Decision.Action()
		if !ok || !slices.Equal(want.DependsOn, step.dependsOn) || action != bindingAction(step.action, step.binding, false) {
			return mismatch
		}
		ready[action.ID] = action.Operation == NoopVolume
		reviewed = reviewed[1:]
	}
	if len(reviewed) != 0 {
		return mismatch
	}
	return nil
}

// PlanVolumeComponents returns only decisions reachable from verified
// prerequisites. A proposed change, including local finalization, needs a
// fresh plan before its dependents can even be observed.
func PlanVolumeComponents(ctx context.Context, name string, target VolumeTarget, components []VolumeComponent, bindings map[string]VolumeBinding, observe ObserveVolume) (VolumePlan, error) {
	steps, err := volumeSteps(name, target, components, bindings)
	if err != nil {
		return VolumePlan{}, err
	}
	ready := make(map[string]bool)
	var decisions []ComponentDecision
next:
	for _, step := range steps {
		for _, id := range step.dependsOn {
			if !ready[id] {
				continue next
			}
		}
		decision := planVolume(ctx, step.action, step.binding, step.shared, observe)
		if err := ctx.Err(); err != nil {
			return VolumePlan{}, err
		}
		action, ok := decision.Action()
		ready[step.action.ID] = ok && action.Operation == NoopVolume
		decisions = append(decisions, ComponentDecision{ID: step.action.ID, DependsOn: step.dependsOn, Decision: decision})
	}
	return VolumePlan{steps: decisions}, nil
}
