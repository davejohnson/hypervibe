//go:build integration

package state

import (
	"context"
	"maps"
	"os"
	"slices"
	"testing"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

func (f *applyFixture) replanComponents(t *testing.T, want string) string {
	t.Helper()
	if err := f.db.Close(); err != nil {
		t.Fatal(err)
	}
	var result struct{ First, Next string }
	f.typescript(t, map[string]string{"operation": "components", "id": f.Staged}, &result)
	if result.Next != want || (result.First == "") != (want == "blocked" || want == "noop") {
		t.Fatalf("TypeScript proposed %+v, expected %s", result, want)
	}
	return result.First
}

func currentComponents(t *testing.T, retained map[string]volumeIdentity) planner.VolumePlan {
	t.Helper()
	target := planner.VolumeTarget{Provider: "fixture", ProjectID: "native-project", EnvironmentID: "staging", ServiceID: "service-1", MountPath: "/data"}
	components := []planner.VolumeComponent{
		{Key: "filesystem", Description: "filesystem", DependsOn: []string{}, Operation: planner.CreateVolume, Billable: new(true)},
		{Key: "network", Description: "network", DependsOn: []string{}, Operation: planner.CreateVolume, Billable: new(true)},
		{Key: "attachment", Description: "Attach disk", DependsOn: []string{"filesystem", "network"}, Operation: planner.UpdateVolume, Billable: new(false)},
	}
	bindings := map[string]planner.VolumeBinding{}
	for _, item := range components {
		b := planner.VolumeBinding{State: planner.Unbound}
		if previous, ok := retained[item.Key]; ok {
			b = planner.VolumeBinding{Target: target, State: previous.State, ExternalID: previous.ID}
			b.Target.Component = item.Key
		}
		bindings[item.Key] = b
	}
	plan, err := planner.PlanVolumeComponents(t.Context(), "web", target, components, bindings, observeDisk)
	if err != nil {
		t.Fatal(err)
	}
	return plan
}

func (f *applyFixture) resumeComponents(t *testing.T, id string, retained map[string]volumeIdentity) ApplyClaim {
	t.Helper()
	_, scope, _ := f.reviewed(t, id)
	approved, err := currentComponents(t, retained).CheckApproval(t.Context(), scope, NewReader().ReadVolumeApproval)
	if err != nil {
		t.Fatal(err)
	}
	f.db = f.open(t)
	return claimApply(t, f.db, approved)
}

func partialComponents(t *testing.T, result func(VolumeAttempt) VolumeWrite) *applyFixture {
	t.Helper()
	f := newBrowserFixture(t, "scoped")
	claim := f.executionClaim(t, f.Staged, "")
	driver := testDriver()
	driver.WriteIfAbsent = func(_ context.Context, a VolumeChange) (VolumeWrite, error) {
		if a.Target.Component == "filesystem" {
			return a.Attempt().Acknowledged("disk-1"), nil
		}
		return result(a.Attempt()), nil
	}
	driver.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
		if target.Component == "network" && id != "" {
			return planner.VolumeObservation{}, nil
		}
		return observeDisk(ctx, target, id)
	}
	if err := claim.Execute(t.Context(), driver); err == nil {
		t.Fatal("expected partial attempt")
	}
	return f
}

func TestComponentRecoverySkipsCompletedWrites(t *testing.T) {
	f := partialComponents(t, VolumeAttempt.Refused)
	id := f.replanComponents(t, "network")
	retained := map[string]volumeIdentity{"filesystem": {planner.Bound, "disk-1"}}
	claim := f.resumeComponents(t, id, retained)
	driver := testDriver()
	var writes int
	driver.WriteIfAbsent = func(_ context.Context, a VolumeChange) (VolumeWrite, error) {
		writes++
		if a.Target.Component != "network" || a.Operation != planner.CreateVolume {
			t.Fatalf("unexpected write: %+v", a)
		}
		return a.Attempt().Acknowledged("net-1"), nil
	}
	if err := claim.Execute(t.Context(), driver); err != nil {
		t.Fatal(err)
	}
	if writes != 1 {
		t.Fatalf("got %d writes", writes)
	}
	f.checkSteps(t, claim.ID(), "succeeded", false, startNetwork, "volume:web:network success")
	got := f.volume(t, false).Web.Components
	if len(got) != 2 || got["filesystem"] != retained["filesystem"] || got["network"] != (volumeIdentity{planner.Bound, "net-1"}) {
		t.Fatalf("lost retained identity: %+v", got)
	}
}

func (f *applyFixture) exitDuringNetwork(t *testing.T, point string) {
	claim := f.executionClaim(t, f.Staged, "")
	driver := testDriver()
	driver.WriteIfAbsent = func(_ context.Context, a VolumeChange) (VolumeWrite, error) {
		if a.Target.Component == "filesystem" {
			return a.Attempt().Acknowledged("disk-1"), nil
		}
		if point == "network dispatch" {
			os.Exit(17)
		}
		return a.Attempt().Acknowledged("net-1"), nil
	}
	driver.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
		if target.Component == "network" && id == "net-1" {
			os.Exit(17)
		}
		return observeDisk(ctx, target, id)
	}
	t.Fatalf("worker missed network exit: %v", claim.Execute(t.Context(), driver))
}

func TestComponentRecoveryAfterCrash(t *testing.T) {
	for _, point := range []string{"network dispatch", "network verification"} {
		t.Run(point, func(t *testing.T) {
			f := newBrowserFixture(t, "scoped")
			f.worker(t, point, "", 17)
			f.db = f.open(t)
			var id string
			if err := f.db.QueryRow("SELECT id FROM runs WHERE type='apply'").Scan(&id); err != nil {
				t.Fatal(err)
			}
			conflict := requireConflict(t, f.db, f.approved(t, f.Staged), "plan_in_progress", id)
			if err := conflict.MarkInterrupted(t.Context()); err != nil {
				t.Fatal(err)
			}
			f.checkSteps(t, id, "failed", true, startDisk, endDisk, startNetwork)
			requireConflict(t, f.db, f.approved(t, f.Staged), "outcome_unknown", id)
			retained := map[string]volumeIdentity{"filesystem": {planner.Bound, "disk-1"}}
			if point == "network dispatch" {
				f.replanComponents(t, "blocked")
				retained["network"] = volumeIdentity{State: planner.Creating}
				if got := f.volume(t, false).Web.Components; !maps.Equal(got, retained) {
					t.Fatalf("lost intent: %+v", got)
				}
				_, scope, _ := f.reviewed(t, f.Staged)
				if _, err := currentComponents(t, retained).Review(scope); err == nil {
					t.Fatal("unresolved create became reviewable")
				}
				return
			}

			// The new approval only finalizes the acknowledged network ID.
			// Even an exact observation cannot unlock the attachment in this plan.
			retained["network"] = volumeIdentity{planner.Identified, "net-1"}
			recovery := f.resumeComponents(t, f.replanComponents(t, "network"), retained)
			if err := recovery.Execute(t.Context(), testDriver()); err != nil {
				t.Fatal(err)
			}
			f.checkSteps(t, recovery.ID(), "succeeded", false, startNetwork, "volume:web:network success")
			retained["network"] = volumeIdentity{planner.Bound, "net-1"}
			if got := f.volume(t, false).Web.Components; !maps.Equal(got, retained) {
				t.Fatalf("lost completed components: %+v", got)
			}

			attachment := f.resumeComponents(t, f.replanComponents(t, "attachment"), retained)
			driver := testDriver()
			var reads []string
			driver.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
				reads = append(reads, target.Component+"="+id)
				return observeDisk(ctx, target, id)
			}
			driver.WriteIfAbsent = func(_ context.Context, a VolumeChange) (VolumeWrite, error) {
				if a.Target.Component != "attachment" || a.Billable || a.Operation != planner.UpdateVolume ||
					!maps.Equal(a.Prerequisites, map[string]string{"filesystem": "disk-1", "network": "net-1"}) ||
					!slices.Equal(reads, []string{"filesystem=disk-1", "network=net-1", "attachment="}) {
					t.Fatalf("unsafe attachment %+v after %v", a, reads)
				}
				a.Prerequisites["filesystem"] = "different"
				return a.Attempt().Acknowledged("mount-1"), nil
			}
			if err := attachment.Execute(t.Context(), driver); err != nil {
				t.Fatal(err)
			}
			f.checkSteps(t, attachment.ID(), "succeeded", false, "volume:web:attachment pending", "volume:web:attachment success")
			retained["attachment"] = volumeIdentity{planner.Bound, "mount-1"}
			if got := f.volume(t, false).Web.Components; !maps.Equal(got, retained) {
				t.Fatalf("failed to preserve identities: %+v", got)
			}
			f.replanComponents(t, "noop")
			_, scope, _ := f.reviewed(t, f.Staged)
			result, err := currentComponents(t, retained).CheckApproval(t.Context(), scope, nil)
			if _, ok := result.ReservationScope(); ok || err != nil || len(result.Changes()) != 0 {
				t.Fatalf("converged mount authorized work: %v", err)
			}
		})
	}
}

func TestComponentRecoveryRejectsChangedEvidence(t *testing.T) {
	for name, edit := range map[string]string{
		"changed ID":          "json_set(platform_bindings,'$.serviceVolumes.web.components.filesystem.externalId','other')",
		"lost ID":             "json_remove(platform_bindings,'$.serviceVolumes.web.components.filesystem')",
		"downgraded identity": "json_set(platform_bindings,'$.serviceVolumes.web.components.filesystem.state','identified')",
		"unexpected intent":   "json_set(platform_bindings,'$.serviceVolumes.web.components.network',json('{\"state\":\"creating\"}'))",
		"other account":       "json_set(platform_bindings,'$.serviceVolumes.web.target.instanceScope.accountId','foreign')",
		"changed live disk":   "",
	} {
		t.Run(name, func(t *testing.T) {
			f := partialComponents(t, VolumeAttempt.Refused)
			id := f.replanComponents(t, "network")
			claim := f.resumeComponents(t, id, map[string]volumeIdentity{"filesystem": {planner.Bound, "disk-1"}})
			if edit != "" {
				if _, err := f.db.Exec("UPDATE environments SET platform_bindings="+edit+" WHERE id=?", f.EnvironmentID); err != nil {
					t.Fatal(err)
				}
			}
			driver := testDriver()
			driver.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
				if edit != "" || target.Component != "filesystem" || id != "disk-1" {
					t.Fatalf("unexpected read %s %s", target.Component, id)
				}
				return observeDisk(ctx, target, "different")
			}
			driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
				t.Fatal("stale recovery reached a write")
				return VolumeWrite{}, nil
			}
			if err := claim.Execute(t.Context(), driver); err == nil {
				t.Fatal("accepted stale evidence")
			}
			f.checkSteps(t, claim.ID(), "failed", false)
		})
	}
}

func TestComponentRecoveryMixedPlan(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	start := f.executionClaim(t, f.Staged, "")
	driver := testDriver()
	driver.WriteIfAbsent = func(_ context.Context, a VolumeChange) (VolumeWrite, error) {
		if a.Target.Component != "filesystem" {
			t.Fatal("continued after an interrupted write")
		}
		return a.Attempt().Acknowledged("disk-1"), context.DeadlineExceeded
	}
	if err := start.Execute(t.Context(), driver); err == nil {
		t.Fatal("expected interrupted disk write")
	}
	retained := map[string]volumeIdentity{"filesystem": {planner.Identified, "disk-1"}}
	id := f.replanComponents(t, "filesystem,network")
	claim := f.resumeComponents(t, id, retained)
	if err := claim.Execute(t.Context(), testDriver()); err == nil {
		t.Fatal("accepted a driver without a writer")
	}
	f.checkSteps(t, claim.ID(), "failed", false)
	if got := f.volume(t, false).Web.Components; !maps.Equal(got, retained) {
		t.Fatalf("partial finalization: %v", got)
	}

	id = f.replanComponents(t, "filesystem,network")
	claim = f.resumeComponents(t, id, retained)
	driver.WriteIfAbsent = func(_ context.Context, a VolumeChange) (VolumeWrite, error) {
		if a.Target.Component != "network" || len(a.Prerequisites) != 0 {
			t.Fatalf("unexpected dispatch %+v", a)
		}
		return a.Attempt().Acknowledged("net-1"), nil
	}
	if err := claim.Execute(t.Context(), driver); err != nil {
		t.Fatal(err)
	}
	f.checkSteps(t, claim.ID(), "succeeded", false, startDisk, endDisk, startNetwork, "volume:web:network success")
	want := map[string]volumeIdentity{"filesystem": {planner.Bound, "disk-1"}, "network": {planner.Bound, "net-1"}}
	if got := f.volume(t, false).Web.Components; !maps.Equal(got, want) {
		t.Fatalf("wrong retained IDs: %v", got)
	}
}

func TestComponentRecoveryRequiresExactReview(t *testing.T) {
	f := partialComponents(t, func(a VolumeAttempt) VolumeWrite { return a.Acknowledged("net-1") })
	id := f.replanComponents(t, "network")
	_, scope, _ := f.reviewed(t, id)
	retained := map[string]volumeIdentity{"filesystem": {planner.Bound, "disk-1"}, "network": {planner.Identified, "net-1"}}
	for _, key := range []string{"filesystem", "network"} {
		swapped := maps.Clone(retained)
		old := swapped[key]
		old.ID = "replacement"
		swapped[key] = old
		rejectReview(t, currentComponents(t, swapped), scope)
	}
	f.rejectSavedChanges(t, id, map[string]string{
		"missing verified ID":     "json_remove(plan,'$.actions[0].metadata.externalId')",
		"no-op with billing":      "json_set(plan,'$.actions[0].billable',json('true'))",
		"no-op with confirmation": "json_set(plan,'$.actions[0].requiresConfirm',json('true'))",
		"shared prerequisite":     "json_set(plan,'$.actions[0].reason','Shared prerequisite is ready; no ownership or teardown authority acquired.')",
		"finalize missing ID":     "json_remove(plan,'$.actions[1].metadata.externalId')",
		"finalize as write":       "json_set(plan,'$.actions[1].metadata.operation','serviceVolumeComponentApply')",
		"finalize as create":      "json_set(plan,'$.actions[1].type','create')",
		"unspecified pricing":     "json_remove(plan,'$.actions[1].billable')",
		"duplicate dependency":    "json_set(plan,'$.actions[1].dependsOn',json_array('volume:web:filesystem','volume:web:filesystem'))",
		"self dependency":         "json_set(plan,'$.actions[1].dependsOn',json_array('volume:web:network'))",
	})
}

func TestComponentRecoveryFromTypeScript(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	var old struct{ ID string }
	f.typescript(t, map[string]string{"operation": "interruptedComponents", "id": f.Staged}, &old)
	f.db = f.open(t)
	requireConflict(t, f.db, f.approved(t, f.Staged), "outcome_unknown", old.ID)
	retained := map[string]volumeIdentity{"filesystem": {planner.Bound, "disk-1"}, "network": {planner.Identified, "net-1"}}
	if got := f.volume(t, false).Web.Components; !maps.Equal(got, retained) {
		t.Fatalf("unexpected TypeScript bindings: %v", got)
	}
	claim := f.resumeComponents(t, f.replanComponents(t, "network"), retained)
	if err := claim.Execute(t.Context(), testDriver()); err != nil {
		t.Fatal(err)
	}
	f.checkSteps(t, claim.ID(), "succeeded", false, startNetwork, "volume:web:network success")
	retained["network"] = volumeIdentity{planner.Bound, "net-1"}
	if got := f.volume(t, false).Web.Components; !maps.Equal(got, retained) {
		t.Fatalf("TypeScript read changed IDs: %v", got)
	}
	f.replanComponents(t, "attachment")
}
