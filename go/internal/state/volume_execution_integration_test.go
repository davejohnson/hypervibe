//go:build integration

package state

import (
	"context"
	"errors"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

func (f *applyFixture) executionClaim(t *testing.T, id string, retained string) ApplyClaim {
	t.Helper()
	plan, scope, _ := f.reviewed(t, id)
	if retained != "" {
		target := planner.VolumeTarget{Provider: "fixture", ProjectID: "native-project", EnvironmentID: "staging", ServiceID: "service-1", MountPath: "/data"}
		plan = planner.PlanVolume(t.Context(), "web", target, planner.VolumeBinding{State: planner.Identified, Target: target, ExternalID: retained}, observeDisk)
	}
	approved, err := plan.CheckApproval(t.Context(), scope, NewReader().ReadVolumeApproval)
	if err != nil {
		t.Fatal(err)
	}
	f.db = f.open(t)
	return claimApply(t, f.db, approved)
}

func observeDisk(_ context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
	if id == "" {
		return target.Absent(), nil
	}
	return target.Present(id, planner.VolumeStatus{PendingDeletion: new(false)}), nil
}

func testDriver() VolumeDriver {
	return VolumeDriver{Provider: "fixture", AccountID: "account", Observe: observeDisk}
}

type storedVolume struct {
	Web         retainedMount
	Next, First string
}

func (f *applyFixture) volume(t *testing.T, recover bool) storedVolume {
	t.Helper()
	var got storedVolume
	f.typescript(t, map[string]any{"operation": "bindings", "environmentId": f.EnvironmentID, "id": f.First, "recover": recover}, &got)
	return got
}

func TestVolumeExecutionRequiresDurableEvidence(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	claim := f.executionClaim(t, f.First, "")
	driver := testDriver()
	var writes, reads int
	driver.WriteIfAbsent = func(_ context.Context, action VolumeChange) (VolumeWrite, error) {
		writes++
		if action.ID != "volume:web" || action.Operation != planner.CreateVolume || reads != 1 {
			t.Fatalf("unexpected write %+v after %d reads", action, reads)
		}
		got := f.volume(t, false)
		if got.Web.Identity != (volumeIdentity{State: planner.Creating}) || got.Next != "blocked" {
			t.Fatalf("before write: %+v", got)
		}
		return action.Attempt().Acknowledged("disk-1"), nil
	}
	driver.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
		reads++
		if reads == 2 {
			got := f.volume(t, false)
			if id != "disk-1" || got.Web.Identity != (volumeIdentity{planner.Identified, id}) || got.Next != "update" {
				t.Fatalf("before verification: %q, %+v", id, got)
			}
		}
		return observeDisk(ctx, target, id)
	}
	if err := claim.Execute(t.Context(), driver); err != nil {
		t.Fatal(err)
	}
	got := f.volume(t, false)
	if writes != 1 || reads != 2 || got.Web.Identity != (volumeIdentity{planner.Bound, "disk-1"}) || got.Next != "noop" {
		t.Fatalf("after %d writes and %d reads: %+v", writes, reads, got)
	}
	f.checkSteps(t, claim.ID(), "succeeded", false, "volume:web pending", "volume:web success")
}

func TestVolumeExecutionPreservesLocalPluginData(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	claim := f.executionClaim(t, f.First, "")
	// The checkout size limit must not prevent SQLite from saving an acknowledged ID.
	plugin := `"plugin": { "revision": 9007199254740993, "local": "` + strings.Repeat("x", 1<<20) + `" }`
	f.edit(t, database, `UPDATE environments SET platform_bindings='{' || ? || ',' || substr(platform_bindings,2) WHERE id=?`, plugin, f.EnvironmentID)
	driver := testDriver()
	driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		return change.Attempt().Acknowledged("disk-1"), nil
	}
	if err := claim.Execute(t.Context(), driver); err != nil {
		t.Fatal(err)
	}
	var stored string
	if err := f.db.QueryRow("SELECT platform_bindings FROM environments WHERE id=?", f.EnvironmentID).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if f.volume(t, false).Web.Identity != (volumeIdentity{planner.Bound, "disk-1"}) {
		t.Fatal("lost the acknowledged disk")
	}
	if !strings.Contains(stored, plugin) {
		t.Fatal("saving the disk rewrote unrelated plugin data")
	}
}

func TestVolumeExecutionStopsAtFirstUnverifiedComponent(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	claim := f.executionClaim(t, f.Staged, "")
	driver := testDriver()
	writes := 0
	driver.WriteIfAbsent = func(_ context.Context, a VolumeChange) (VolumeWrite, error) {
		writes++
		if a.Target.Component != "filesystem" {
			t.Fatal("released the next step")
		}
		return a.Attempt().Acknowledged("fs-1"), nil
	}
	driver.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
		if id != "" {
			target.ServiceID = "other"
		}
		return observeDisk(ctx, target, id)
	}
	err := claim.Execute(t.Context(), driver)
	got := f.volume(t, false).Web
	if err == nil || writes != 1 || len(got.Components) != 1 || got.Components["filesystem"] != (volumeIdentity{planner.Identified, "fs-1"}) {
		t.Fatalf("wrong target verified: %+v, %v", got, err)
	}
	f.checkSteps(t, claim.ID(), "failed", true, startDisk)
}

func TestVolumeExecutionPartialRefusal(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	claim := f.executionClaim(t, f.Staged, "")
	driver := testDriver()
	driver.WriteIfAbsent = func(_ context.Context, a VolumeChange) (VolumeWrite, error) {
		switch a.Target.Component {
		case "filesystem":
			return a.Attempt().Acknowledged("fs-1"), nil
		case "network":
			got := f.volume(t, false).Web
			if got.Components["filesystem"] != (volumeIdentity{planner.Bound, "fs-1"}) || got.Components["network"].State != planner.Creating {
				t.Fatalf("before second write: %+v", got)
			}
			return a.Attempt().Refused(), nil
		}
		t.Fatal("unapproved component")
		return VolumeWrite{}, nil
	}
	err := claim.Execute(t.Context(), driver)
	got := f.volume(t, false).Web
	if err == nil || len(got.Components) != 1 || got.Components["filesystem"] != (volumeIdentity{planner.Bound, "fs-1"}) {
		t.Fatalf("lost earlier component: %+v, %v", got, err)
	}
	f.checkSteps(t, claim.ID(), "pending", false, startDisk, endDisk, startNetwork, "volume:web:network failure")
}

func (f *applyFixture) exitDuringExecution(t *testing.T, point string) {
	claim := f.executionClaim(t, f.First, "")
	driver := testDriver()
	driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		if point == "during write" {
			os.Exit(17)
		}
		return change.Attempt().Acknowledged("disk-1"), nil
	}
	driver.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
		if id == "disk-1" {
			os.Exit(17)
		}
		return observeDisk(ctx, target, id)
	}
	t.Fatalf("did not reach exit point: %v", claim.Execute(t.Context(), driver))
}

func TestVolumeExecutionCrashRecovery(t *testing.T) {
	for _, point := range []string{"during write", "before verification"} {
		t.Run(point, func(t *testing.T) {
			f := newBrowserFixture(t, "scoped")
			f.worker(t, point, "", 17)
			f.db = f.open(t)
			var id string
			if err := f.db.QueryRow("SELECT id FROM runs WHERE type='apply'").Scan(&id); err != nil {
				t.Fatal(err)
			}
			conflict := requireConflict(t, f.db, f.approved(t, f.First), "plan_in_progress", id)
			if err := conflict.MarkInterrupted(t.Context()); err != nil {
				t.Fatal(err)
			}
			f.checkSteps(t, id, "failed", true, "volume:web pending")
			if err := f.db.Close(); err != nil {
				t.Fatal(err)
			}
			if point == "during write" {
				got := f.volume(t, false)
				if got.Web.Identity != (volumeIdentity{State: planner.Creating}) || got.Next != "blocked" {
					t.Fatalf("lost intent: %+v", got)
				}
				// A separate, still valid browser approval cannot overwrite the unresolved intent.
				second := f.executionClaim(t, f.Staged, "")
				driver := testDriver()
				driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
					t.Fatal("duplicate write")
					return VolumeWrite{}, nil
				}
				if err := second.Execute(t.Context(), driver); err == nil {
					t.Fatal("stale approval accepted")
				}
				f.checkSteps(t, second.ID(), "failed", false)
				return
			}
			recovery := f.volume(t, true)
			claim := f.executionClaim(t, recovery.First, "disk-1")
			// The freshly approved action has no write capability.
			if err := claim.Execute(t.Context(), testDriver()); err != nil {
				t.Fatal(err)
			}
			got := f.volume(t, false)
			if got.Web.Identity != (volumeIdentity{planner.Bound, "disk-1"}) || got.Next != "noop" {
				t.Fatalf("lost identity: %+v", got)
			}
			f.checkSteps(t, claim.ID(), "succeeded", false, "volume:web pending", "volume:web success")
		})
	}
}

func acknowledgeDisk(a VolumeAttempt) VolumeWrite {
	return a.Acknowledged("disk-1")
}

func TestVolumeExecutionWriteEvidence(t *testing.T) {
	unknown := func(VolumeAttempt) VolumeWrite { return VolumeWrite{} }
	otherAccount := func(a VolumeAttempt) VolumeWrite {
		a.AccountID = "different-account"
		return a.Acknowledged("disk-1")
	}
	lateRefusal := func(a VolumeAttempt) VolumeWrite {
		a.RunID = "earlier-run"
		return a.Refused()
	}
	for _, tc := range []struct {
		name            string
		result          func(VolumeAttempt) VolumeWrite
		failure, cancel bool
		want            volumeIdentity
	}{
		{"unknown", unknown, false, false, volumeIdentity{State: planner.Creating}},
		{"wrong account", otherAccount, false, false, volumeIdentity{State: planner.Creating}},
		{"late refusal", lateRefusal, false, false, volumeIdentity{State: planner.Creating}},
		{"refused", VolumeAttempt.Refused, false, false, volumeIdentity{}},
		{"conflicting refusal", VolumeAttempt.Refused, true, false, volumeIdentity{State: planner.Creating}},
		{"lost response", unknown, true, false, volumeIdentity{State: planner.Creating}},
		{"error with identity", acknowledgeDisk, true, false, volumeIdentity{planner.Identified, "disk-1"}},
		{"canceled with identity", acknowledgeDisk, false, true, volumeIdentity{planner.Identified, "disk-1"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newBrowserFixture(t, "scoped")
			claim := f.executionClaim(t, f.First, "")
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			driver := testDriver()
			driver.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
				if id != "" {
					t.Fatal("unexpected verification after interruption")
				}
				return observeDisk(ctx, target, id)
			}
			driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
				if tc.cancel {
					cancel()
				}
				if tc.failure {
					return tc.result(change.Attempt()), errors.New("private provider detail")
				}
				return tc.result(change.Attempt()), nil
			}
			err := claim.Execute(ctx, driver)
			got := f.volume(t, false)
			if err == nil || strings.Contains(err.Error(), "private provider detail") || errors.Is(err, context.Canceled) != tc.cancel || got.Web.Identity != tc.want {
				t.Fatalf("got %+v, %v", got, err)
			}
			if tc.want.State == "" {
				f.checkSteps(t, claim.ID(), "failed", false, "volume:web pending", "volume:web failure")
			} else {
				f.checkSteps(t, claim.ID(), "failed", true, "volume:web pending")
			}
		})
	}
}

func TestVolumeExecutionReplayedComponent(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	claim := f.executionClaim(t, f.Staged, "")
	d := testDriver()
	var disk VolumeWrite
	d.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		if change.Target.Component == "filesystem" {
			disk = change.Attempt().Acknowledged("disk-1")
		}
		return disk, nil
	}
	if err := claim.Execute(t.Context(), d); err == nil {
		t.Fatal("accepted a disk receipt for the network")
	}
	f.checkSteps(t, claim.ID(), "failed", true, startDisk, endDisk, startNetwork)
	got := f.volume(t, false).Web.Components
	if got["filesystem"] != (volumeIdentity{planner.Bound, "disk-1"}) || got["network"] != (volumeIdentity{State: planner.Creating}) {
		t.Fatal("replay displaced the disk or supplied a network ID")
	}
	f.replanComponents(t, "blocked")
}

func TestVolumeExecutionEditsDuringWrite(t *testing.T) {
	for _, tc := range []struct {
		name, mutation string
		result         func(VolumeAttempt) VolumeWrite
		want           volumeIdentity
	}{
		{"parallel edit", "UPDATE environments SET platform_bindings=json_set(platform_bindings,'$.parallel',1) WHERE id=?", acknowledgeDisk, volumeIdentity{planner.Identified, "disk-1"}},
		{"parallel edit before refusal", "UPDATE environments SET platform_bindings=json_set(platform_bindings,'$.parallel',1) WHERE id=?", VolumeAttempt.Refused, volumeIdentity{}},
		{"replaced identity", "UPDATE environments SET platform_bindings=json_set(platform_bindings,'$.parallel',1,'$.serviceVolumes.web.state','identified','$.serviceVolumes.web.externalId','different') WHERE id=?", acknowledgeDisk, volumeIdentity{planner.Identified, "different"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newBrowserFixture(t, "scoped")
			claim := f.executionClaim(t, f.First, "")
			driver := testDriver()
			driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
				if _, err := f.db.Exec(tc.mutation, f.EnvironmentID); err != nil {
					t.Fatal(err)
				}
				return tc.result(change.Attempt()), nil
			}
			driver.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
				if id != "" {
					t.Fatal("continued with stale bindings")
				}
				return observeDisk(ctx, target, id)
			}
			err := claim.Execute(t.Context(), driver)
			got := f.volume(t, false)
			var parallel int
			if e := f.db.QueryRow("SELECT json_extract(platform_bindings,'$.parallel') FROM environments WHERE id=?", f.EnvironmentID).Scan(&parallel); e != nil {
				t.Fatal(e)
			}
			if err == nil || parallel != 1 || got.Web.Identity != tc.want {
				t.Fatalf("expected %+v with parallel edit, got %+v, %v", tc.want, got.Web.Identity, err)
			}
			if tc.want.State == "" {
				f.checkSteps(t, claim.ID(), "failed", false, "volume:web pending", "volume:web failure")
			} else {
				f.checkSteps(t, claim.ID(), "failed", true, "volume:web pending")
			}
		})
	}
}

func TestVolumeExecutionRejectsUnsafeStarts(t *testing.T) {
	for name, mutation := range map[string]string{
		"no conditional write": "",
		"wrong account":        "",
		"wrong provider":       "",
		"already present":      "",
		"unknown":              "",
		"read failed":          "",
		"wrong service":        "UPDATE environments SET platform_bindings=json_set(platform_bindings,'$.services.web.serviceId','other')",
		"corrupt volumes":      "UPDATE environments SET platform_bindings=json_set(platform_bindings,'$.serviceVolumes',null)",
		"missing mount":        "UPDATE project_specs SET document=json_remove(document,'$.environments.staging.services.web.volume')",
		"tracked export":       "INSERT INTO environment_binding_sources SELECT id,'example' FROM environments",
		"ignored intent":       "CREATE TRIGGER ignore_intent BEFORE UPDATE OF platform_bindings ON environments BEGIN SELECT RAISE(IGNORE); END",
		"replaced intent":      "CREATE TRIGGER replace_intent AFTER UPDATE OF platform_bindings ON environments BEGIN UPDATE environments SET platform_bindings=OLD.platform_bindings WHERE id=NEW.id; END",
		"stale target":         "",
		"missing retained ID":  "",
	} {
		t.Run(name, func(t *testing.T) {
			kind, id := "scoped", ""
			if name == "missing retained ID" {
				kind, id = "finalize", "disk-1"
			}
			f := newBrowserFixture(t, kind)
			claim := f.executionClaim(t, f.First, id)
			if mutation != "" {
				if _, err := f.db.Exec(mutation); err != nil {
					t.Fatal(err)
				}
			}
			driver := testDriver()
			switch name {
			case "wrong account":
				driver.AccountID = "other"
			case "wrong provider":
				driver.Provider = "other"
			}
			driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
				t.Fatal("unsafe write")
				return VolumeWrite{}, nil
			}
			if name == "no conditional write" {
				driver.WriteIfAbsent = nil
			}
			driver.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
				switch name {
				case "wrong account", "wrong provider", "no conditional write":
					t.Fatal("wrong driver called")
				case "already present":
					return observeDisk(ctx, target, "unexpected")
				case "unknown":
					return planner.VolumeObservation{}, nil
				case "read failed":
					return target.Absent(), errors.New("private detail")
				case "stale target":
					if _, err := f.db.Exec("UPDATE environments SET platform_bindings=json_set(platform_bindings,'$.services.web.serviceId','other')"); err != nil {
						t.Fatal(err)
					}
				}
				return observeDisk(ctx, target, id)
			}
			err := claim.Execute(t.Context(), driver)
			var stopped bool
			if e := f.db.QueryRow("SELECT status='failed' AND receipts='[]' FROM runs WHERE id=?", claim.ID()).Scan(&stopped); e != nil {
				t.Fatal(e)
			}
			if err == nil || strings.Contains(err.Error(), "private detail") || !stopped {
				t.Fatalf("unexpected start: %v, stopped %t", err, stopped)
			}
		})
	}
}

func TestVolumeExecutionCopiesCannotReplay(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	claim := f.executionClaim(t, f.First, "")
	var writes atomic.Int32
	driver := testDriver()
	driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		writes.Add(1)
		return change.Attempt().Acknowledged("disk-1"), nil
	}
	results := make(chan error, 2)
	for range 2 {
		go func() { results <- claim.Execute(t.Context(), driver) }()
	}
	a, b := <-results, <-results
	if (a == nil) == (b == nil) || writes.Load() != 1 {
		t.Fatalf("duplicate execution: %v, %v, writes %d", a, b, writes.Load())
	}
	f.checkSteps(t, claim.ID(), "succeeded", false, "volume:web pending", "volume:web success")
}

func TestVolumeExecutionRejectsStaleResults(t *testing.T) {
	for name, mutation := range map[string]string{
		"environment renamed": "UPDATE environments SET name='different' WHERE id=?",
		"spec replaced":       "UPDATE project_specs SET document='{}' WHERE project_id=(SELECT project_id FROM environments WHERE id=?)",
		"plan changed":        "UPDATE runs SET plan=json_set(plan,'$.observedFingerprint','new') WHERE type='plan' AND environment_id=?",
		"parallel edit":       "UPDATE environments SET platform_bindings=json_set(platform_bindings,'$.parallel',1) WHERE id=?",
		"ignored binding":     "CREATE TRIGGER ignore_bound BEFORE UPDATE OF platform_bindings ON environments BEGIN SELECT RAISE(IGNORE); END",
		"lost owner":          "UPDATE runs SET plan=json_set(plan,'$.owner.host','other') WHERE type='apply' AND environment_id=?",
	} {
		t.Run(name, func(t *testing.T) {
			f := newBrowserFixture(t, "scoped")
			claim := f.executionClaim(t, f.First, "")
			driver := testDriver()
			driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
				return change.Attempt().Acknowledged("disk-1"), nil
			}
			driver.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
				if id != "" {
					var args []any
					if strings.Contains(mutation, "?") {
						args = append(args, f.EnvironmentID)
					}
					if _, err := f.db.Exec(mutation, args...); err != nil {
						t.Fatal(err)
					}
				}
				return observeDisk(ctx, target, id)
			}
			err := claim.Execute(t.Context(), driver)
			var state, status string
			var edited, receipts int
			if e := f.db.QueryRow(`SELECT json_extract(e.platform_bindings,'$.serviceVolumes.web.state'), coalesce(json_extract(e.platform_bindings,'$.parallel'),0),
				r.status,json_array_length(r.receipts) FROM environments e JOIN runs r ON r.environment_id=e.id WHERE r.id=?`, claim.ID()).Scan(&state, &edited, &status, &receipts); e != nil {
				t.Fatal(e)
			}
			if err == nil || state != "identified" || receipts != 1 || (name == "parallel edit" && edited != 1) || (name == "lost owner" && status != "running") || (name != "lost owner" && status != "failed") {
				t.Fatalf("stale result: %s, %s, %d receipts, edit %d: %v", state, status, receipts, edited, err)
			}
		})
	}
}
