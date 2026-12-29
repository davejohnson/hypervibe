package planner_test

import (
	"context"
	"crypto/sha256"
	"errors"
	"slices"
	"testing"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

func scope() planner.ReviewScope {
	return planner.ReviewScope{
		PlanID: "review-1", ProjectID: "local-project", EnvironmentID: "local-staging",
		AccountID: "account-1", SpecRevision: 3, StateRevision: "snapshot-1",
		SavedPlanHash: sha256.Sum256([]byte("synthetic saved plan")),
	}
}

func attachmentPlan() componentReplay {
	r := stagedMount()
	r.retain("filesystem", planner.Bound, "disk")
	r.Reads["filesystem"] = present("disk")
	return r
}

func review(t *testing.T, plan planner.VolumePlan, s planner.ReviewScope) planner.VolumeReview {
	t.Helper()
	got, err := plan.Review(s)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func approved(saved planner.VolumeReview, ids ...string) planner.ReadVolumeApproval {
	return func(context.Context, planner.ReviewScope) (planner.VolumeReview, []string, error) {
		return saved, ids, nil
	}
}

func requireRejection(t *testing.T, result planner.ApprovedVolumePlan, err error) {
	t.Helper()
	if err == nil || len(result.Changes()) != 0 {
		t.Fatalf("expected rejection with no changes, got %v, %v", result.Changes(), err)
	}
}

const attach = "volume:web:attachment"

func singleReviewCases() []replay {
	return []replay{
		{Name: "unchanged", Target: mount(), Binding: planner.VolumeBinding{State: planner.Unbound}, Read: volumeRead{State: "absent"}},
		{Name: "finalization", Target: mount(), Binding: planner.VolumeBinding{State: planner.Identified, Target: mount(), ExternalID: "disk"}, Read: present("disk")},
	}
}

func TestCreateApprovalCannotFinalizeTheSameVolume(t *testing.T) {
	cases := singleReviewCases()
	saved := review(t, cases[0].run(t), scope())
	read := approved(saved, "volume:web")
	result, err := cases[0].run(t).CheckApproval(t.Context(), scope(), read)
	changes := result.Changes()
	if err != nil || len(changes) != 1 {
		t.Fatalf("expected one approved create, got %v, %v", changes, err)
	}
	action, ok := changes[0].Decision.Action()
	if !ok || action.Operation != planner.CreateVolume || !action.Billable || action.ID != "volume:web" {
		t.Fatalf("wrong change approved: %+v", action)
	}
	result, err = cases[1].run(t).CheckApproval(t.Context(), scope(), read)
	requireRejection(t, result, err)
}

type reviewCase struct {
	componentReplay
	Scope planner.ReviewScope
}

func reviewCases() []reviewCase {
	var cases []reviewCase
	add := func(name string) *reviewCase {
		r := attachmentPlan()
		r.Name = name
		cases = append(cases, reviewCase{r, scope()})
		return &cases[len(cases)-1]
	}
	add("unchanged")
	add("plan ID").Scope.PlanID = "review-2"
	add("local project").Scope.ProjectID = "other-project"
	add("local environment").Scope.EnvironmentID = "other-environment"
	add("account").Scope.AccountID = "other-account"
	add("spec revision").Scope.SpecRevision++
	add("state revision").Scope.StateRevision = "snapshot-2"
	add("operation").Components[1].Operation = planner.CreateVolume
	add("billable").Components[1].Billable = new(true)
	add("cost description").Components[1].Description = "Attach with a monthly fee"
	add("dependency").Components[1].DependsOn = []string{"filesystem"}
	add("dependency order").Components[1].DependsOn = []string{"filesystem", "network"}
	changed := add("retained identity")
	changed.retain("filesystem", planner.Bound, "another-disk")
	changed.Reads["filesystem"] = present("another-disk")
	moved := add("native scope")
	moved.Target.ServiceID = "another-service"
	moved.retain("filesystem", planner.Bound, "disk")
	reordered := add("action order")
	reordered.Components[2], reordered.Components[3] = reordered.Components[3], reordered.Components[2]
	more := add("additional change")
	more.Components = append(more.Components, planner.VolumeComponent{
		Key: "storage", Description: "Create storage", DependsOn: []string{},
		Operation: planner.CreateVolume, Billable: new(true),
	})
	more.Bindings["storage"] = planner.VolumeBinding{State: planner.Unbound}
	more.Reads["storage"] = volumeRead{State: "absent"}
	return cases
}

func TestApprovalBindsCompleteVolumePlan(t *testing.T) {
	original, _ := attachmentPlan().run(t)
	read := approved(review(t, original, scope()), attach)
	for _, r := range reviewCases() {
		t.Run(r.Name, func(t *testing.T) {
			current, _ := r.run(t)
			result, err := current.CheckApproval(t.Context(), r.Scope, read)
			if r.Name != "unchanged" {
				requireRejection(t, result, err)
				return
			}
			changes := result.Changes()
			if err != nil || len(changes) != 1 || changes[0].ID != attach ||
				!slices.Equal(changes[0].DependsOn, []string{"volume:web:network", "volume:web:filesystem"}) {
				t.Fatalf("expected the original attachment with both dependencies, got %v, %v", changes, err)
			}
		})
	}
}

func TestApprovalPreservesSharedPrerequisiteIdentity(t *testing.T) {
	original, _ := attachmentPlan().run(t)
	r := attachmentPlan()
	r.Reads["network"] = present("different-shared-network")
	current, _ := r.run(t)
	result, err := current.CheckApproval(t.Context(), scope(), approved(review(t, original, scope()), attach))
	requireRejection(t, result, err)
}

func TestReservationRequiresTheOriginalSavedPlan(t *testing.T) {
	plan, _ := attachmentPlan().run(t)
	saved := review(t, plan, scope())
	current := scope()
	current.SavedPlanHash = sha256.Sum256([]byte("edited plan with identical display"))
	rejected, err := plan.CheckApproval(t.Context(), current, approved(saved, attach))
	requireRejection(t, rejected, err)
	if _, ok := rejected.ReservationScope(); ok {
		t.Fatal("rejected approval could reserve a run")
	}
	current.SavedPlanHash = [sha256.Size]byte{}
	if _, err := plan.Review(current); err == nil {
		t.Fatal("missing saved plan accepted")
	}
}

func TestApprovalIgnoresEditsToDisplayCopies(t *testing.T) {
	original, _ := attachmentPlan().run(t)
	saved := review(t, original, scope())
	display := original.Steps()
	display[2].DependsOn[0] = "substitute"
	display[2].Decision = planner.VolumeDecision{}
	saved.Confirmations()[0] = "substitute"
	current, _ := attachmentPlan().run(t)
	result, err := current.CheckApproval(t.Context(), scope(), approved(saved, attach))
	if err != nil {
		t.Fatal(err)
	}
	result.Changes()[0].DependsOn[0] = "substitute"
	if result.Changes()[0].DependsOn[0] != "volume:web:network" {
		t.Fatal("editing the display changed the approved dependency")
	}
}

func TestConfirmationSetIsExact(t *testing.T) {
	r := stagedMount()
	r.Reads["network"] = volumeRead{State: "absent"}
	plan, _ := r.run(t)
	saved := review(t, plan, scope())
	const disk, network = "volume:web:filesystem", "volume:web:network"
	if !slices.Equal(saved.Confirmations(), []string{disk, network}) {
		t.Fatal("both changes need approval")
	}
	for name, ids := range map[string][]string{
		"none": nil, "missing": {disk}, "duplicate": {disk, disk}, "extra": {disk, network, attach},
		"unrelated": {disk, attach}, "wildcard": {"*"},
	} {
		t.Run(name, func(t *testing.T) {
			result, err := plan.CheckApproval(t.Context(), scope(), approved(saved, ids...))
			requireRejection(t, result, err)
		})
	}
	ids := []string{network, disk}
	result, err := plan.CheckApproval(t.Context(), scope(), approved(saved, ids...))
	if err != nil || len(result.Changes()) != 2 || ids[0] != network {
		t.Fatalf("confirmation order changed the result or the source, got %v, %v", result.Changes(), err)
	}
}

func TestApprovalFailsClosed(t *testing.T) {
	if len((planner.ApprovedVolumePlan{}).Changes()) != 0 {
		t.Fatal("empty approval carries changes")
	}
	unavailable := func(context.Context, planner.ReviewScope) (planner.VolumeReview, []string, error) {
		t.Fatal("unexpected approval read")
		return planner.VolumeReview{}, nil, nil
	}
	result, err := (planner.VolumePlan{}).CheckApproval(t.Context(), scope(), unavailable)
	requireRejection(t, result, err)
	if _, err := (planner.VolumePlan{}).Review(scope()); err == nil {
		t.Fatal("empty plan accepted")
	}
	r := stagedMount()
	r.Reads["network"] = volumeRead{State: "timeout"}
	partial, _ := r.run(t)
	if _, err := partial.Review(scope()); err == nil {
		t.Fatal("an independent change hid a blocked prerequisite")
	}

	single := replay{Target: mount(), Binding: planner.VolumeBinding{State: planner.Unbound}, Read: volumeRead{State: "absent"}}
	plan := single.run(t)
	if _, err := plan.Review(planner.ReviewScope{}); err == nil {
		t.Fatal("empty approval scope accepted")
	}
	saved := review(t, plan, scope())
	result, err = plan.CheckApproval(t.Context(), scope(), nil)
	requireRejection(t, result, err)
	result, err = plan.CheckApproval(t.Context(), scope(), approved(planner.VolumeReview{}, "volume:web"))
	requireRejection(t, result, err)
	for _, failure := range []string{"unreadable", "cancelled"} {
		t.Run(failure, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			result, err := plan.CheckApproval(ctx, scope(), func(_ context.Context, key planner.ReviewScope) (planner.VolumeReview, []string, error) {
				if key != scope() {
					t.Fatal("lookup was not scoped to the exact saved plan")
				}
				if failure == "cancelled" {
					cancel()
					return saved, []string{"volume:web"}, nil
				}
				return saved, []string{"volume:web"}, errors.New("partial approval read")
			})
			requireRejection(t, result, err)
		})
	}

	single.Binding = planner.VolumeBinding{State: planner.Bound, Target: mount(), ExternalID: "disk"}
	single.Read = present("disk")
	noop := single.run(t)
	result, err = noop.CheckApproval(t.Context(), scope(), unavailable)
	if _, ok := result.ReservationScope(); ok || err != nil || len(review(t, noop, scope()).Confirmations()) != 0 || len(result.Changes()) != 0 {
		t.Fatal("no-op plan requested approval or returned changes")
	}
}
