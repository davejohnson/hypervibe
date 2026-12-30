//go:build integration && (linux || darwin)

package state

import (
	"bytes"
	"context"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/davejohnson/hypervibe/go/internal/planner"
	"modernc.org/sqlite"
)

type checkoutChild struct {
	Fixture applyFixture
	Scope   CheckoutVolume
	Point   string
}

// Keep the synthetic provider's effects outside SQLite and Git so a
// rollback or a new process can't hide a repeated dispatch.
func (f *applyFixture) dispatchComponent(t *testing.T, a VolumeChange) VolumeWrite {
	t.Helper()
	id, ok := map[string]string{"filesystem": "disk-1", "network": "net-1", "attachment": "link-1"}[a.Target.Component]
	if !ok {
		t.Fatalf("unexpected component %q", a.Target.Component)
	}
	file, err := os.OpenFile(filepath.Join(f.dir, "dispatches"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = fmt.Fprintln(file, a.Target.Component)
	if err = errors.Join(err, file.Close()); err != nil {
		t.Fatal(err)
	}
	return a.Attempt().Acknowledged(id)
}

func (f *applyFixture) checkDispatches(t *testing.T, want string) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(f.dir, "dispatches"))
	if err != nil || string(data) != want {
		t.Fatalf("provider saw %q, want %q: %v", data, want, err)
	}
}

// Only this child connection gets the triggers. The export boundaries
// fall in the transaction after a checkpoint commits and before the
// source marker commits. A kill inside an identity update tests rollback.
func TestCheckoutCrashWorker(t *testing.T) {
	if os.Getenv("HV_TEST_WORKER") != "checkout-crash" {
		return
	}
	var input checkoutChild
	if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil {
		t.Fatal(err)
	}
	f, q := &input.Fixture, input.Scope
	f.dir = os.Getenv("HYPERVIBE_DATA_DIR")
	q.PublishedHead = fixturePublishedHead(filepath.Join(f.dir, "source"))
	if f.dir == "" || f.dir != os.Getenv("HOME") || f.Staged == "" {
		t.Fatal("expected disposable checkout profile")
	}
	stop := func(point string) {
		if point != input.Point {
			return
		}
		if _, err := fmt.Fprintln(os.Stdout, point); err != nil {
			t.Fatal(err)
		}
		if err := syscall.Kill(os.Getpid(), syscall.SIGKILL); err != nil {
			t.Fatal(err)
		}
	}
	if err := sqlite.RegisterScalarFunction("stop_at_checkpoint", 1, func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		if point, ok := args[0].(string); ok {
			stop(point)
		}
		return nil, nil
	}); err != nil {
		t.Fatal(err)
	}
	c := f.executionClaim(t, f.Staged, "")
	if _, err := f.db.Exec(`
		CREATE TEMP TRIGGER uncommitted_binding AFTER UPDATE OF platform_bindings ON environments
		BEGIN
			SELECT stop_at_checkpoint('uncommitted ' || json_extract(NEW.platform_bindings,'$.serviceVolumes.web.components.network.state'));
		END;
		CREATE TEMP TRIGGER pending_export BEFORE UPDATE ON runs
		WHEN OLD.type='apply'
		BEGIN
			SELECT stop_at_checkpoint('database ' || json_extract(e.platform_bindings,'$.serviceVolumes.web.components.network.state'))
			FROM environments e JOIN environment_binding_sources b ON b.environment_id=e.id
			WHERE e.id=OLD.environment_id AND b.source_commit LIKE 'export:pending:%';
		END;
		CREATE TEMP TRIGGER exchanged_export BEFORE UPDATE OF source_commit ON environment_binding_sources
		WHEN OLD.source_commit LIKE 'export:pending:%' AND NEW.source_commit NOT LIKE 'export:pending:%'
		BEGIN
			SELECT stop_at_checkpoint('file ' || json_extract(platform_bindings,'$.serviceVolumes.web.components.network.state'))
			FROM environments WHERE id=OLD.environment_id;
		END;`); err != nil {
		t.Fatal(err)
	}
	d := testDriver()
	d.WriteIfAbsent = func(_ context.Context, a VolumeChange) (VolumeWrite, error) {
		if a.Target.Component == "network" {
			stop("before dispatch")
		}
		ack := f.dispatchComponent(t, a)
		if a.Target.Component == "network" {
			stop("dispatch")
		}
		return ack, nil
	}
	d.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
		if target.Component == "network" {
			if id == "" {
				stop("between steps")
			} else {
				stop("verification")
			}
		}
		return observeDisk(ctx, target, id)
	}
	if err := c.ExecuteCheckout(t.Context(), d, q); err != nil {
		t.Fatal(err)
	}
	stop("complete")
	t.Fatal("worker never reached the checkpoint")
}

func (f *applyFixture) crashCheckout(t *testing.T, q CheckoutVolume, point string) {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(checkoutChild{*f, q, point})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestCheckoutCrashWorker$")
	cmd.Stdin = bytes.NewReader(raw)
	cmd.Env = []string{"HOME=" + f.dir, "HYPERVIBE_DATA_DIR=" + f.dir, "PATH=" + os.Getenv("PATH"), "HV_TEST_WORKER=checkout-crash"}
	output, err := cmd.CombinedOutput()
	if ctx.Err() != nil || cmd.ProcessState == nil || cmd.ProcessState.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL || string(output) != point+"\n" {
		t.Fatalf("worker missed checkpoint %q: %v %s", point, err, output)
	}
}

func TestCheckoutCrashRecovery(t *testing.T) {
	const disk = "filesystem\n"
	const both = disk + "network\n"
	for _, tc := range []struct {
		point, writes string
		state         planner.BindingState
		fileState     planner.BindingState
		pending       bool
	}{
		{"between steps", disk, "", "", false},
		{"uncommitted creating", disk, "", "", false},
		{"database creating", disk, planner.Creating, "", true},
		{"file creating", disk, planner.Creating, planner.Creating, true},
		{"before dispatch", disk, planner.Creating, planner.Creating, false},
		{"dispatch", both, planner.Creating, planner.Creating, false},
		{"uncommitted identified", both, planner.Creating, planner.Creating, false},
		{"database identified", both, planner.Identified, planner.Creating, true},
		{"file identified", both, planner.Identified, planner.Identified, true},
		{"verification", both, planner.Identified, planner.Identified, false},
		{"uncommitted bound", both, planner.Identified, planner.Identified, false},
		{"database bound", both, planner.Bound, planner.Identified, true},
		{"file bound", both, planner.Bound, planner.Bound, true},
		{"complete", both, planner.Bound, planner.Bound, false},
	} {
		t.Run(tc.point, func(t *testing.T) {
			f := newBrowserFixture(t, "scoped")
			q := cloneVolumeCheckout(t, f, true, true)
			t.Setenv("HYPERVIBE_DATA_DIR", f.dir)
			f.crashCheckout(t, q, tc.point)
			f.checkDispatches(t, tc.writes)
			f.db = f.open(t)
			var id, source string
			if err := f.db.QueryRow(`SELECT r.id,b.source_commit FROM runs r JOIN environment_binding_sources b
				ON b.environment_id=r.environment_id WHERE r.type='apply' AND r.environment_id=?`, f.EnvironmentID).Scan(&id, &source); err != nil {
				t.Fatal(err)
			}
			wantSource := "export:" + q.Commit
			if tc.pending {
				wantSource = "export:pending:" + q.Commit
			}
			if source != wantSource {
				t.Fatalf("source %q, want %q", source, wantSource)
			}
			var saved bindingsFile
			if err := decodeDocument(f.snapshotSync(t).contents, &saved); err != nil {
				t.Fatal(err)
			}
			m, err := q.retained(saved.Environments[q.Environment].Platform)
			if err != nil || !maps.Equal(m.Components, crashComponents(tc.fileState)) {
				t.Fatalf("file at crash: %+v %v", m, err)
			}
			want := crashComponents(tc.state)
			if got := f.volume(t, false).Web.Components; !maps.Equal(got, want) {
				t.Fatalf("SQLite at crash: %v, want %v", got, want)
			}
			events := []string{startDisk, endDisk}
			if tc.state != "" {
				events = append(events, startNetwork)
			}
			approved := f.approved(t, f.Staged)
			reason := "outcome_unknown"
			if tc.point == "complete" {
				reason = "already_applied"
				f.checkSteps(t, id, "succeeded", false, append(events, "volume:web:network success")...)
			} else {
				f.unchangedSync(t, q, true)
				conflict := requireConflict(t, f.db, approved, "plan_in_progress", id)
				if err := conflict.MarkInterrupted(t.Context()); err != nil {
					t.Fatal(err)
				}
				if err := conflict.MarkInterrupted(t.Context()); err == nil {
					t.Fatal("duplicate recovery claimed the same attempt")
				}
				f.checkSteps(t, id, "failed", true, events...)
			}
			requireConflict(t, f.db, approved, reason, id)
			var replay struct{ Reason, ID string }
			f.typescript(t, map[string]string{"operation": "reserve", "id": f.Staged}, &replay)
			if replay.Reason != reason || replay.ID != id {
				t.Fatalf("TypeScript replay: %+v", replay)
			}
			if err := SyncCheckoutVolume(t.Context(), f.db, q); err != nil {
				t.Fatal(err)
			}
			if got := f.inspectExport(t, "export:"+q.Commit); !maps.Equal(got.Components, want) {
				t.Fatal("lost checkpoint evidence")
			}
			f.unchangedSync(t, q, false)
			f.checkDispatches(t, tc.writes)
			f.resumeCheckout(t, q, want)
		})
	}
}

func crashComponents(state planner.BindingState) map[string]volumeIdentity {
	want := map[string]volumeIdentity{"filesystem": {planner.Bound, "disk-1"}}
	switch state {
	case planner.Creating:
		want["network"] = volumeIdentity{State: planner.Creating}
	case planner.Identified, planner.Bound:
		want["network"] = volumeIdentity{state, "net-1"}
	}
	return want
}

func (f *applyFixture) resumeCheckout(t *testing.T, q CheckoutVolume, retained map[string]volumeIdentity) {
	t.Helper()
	checkoutGit(t, ".", "add", "--", checkoutBindings)
	checkoutGit(t, ".", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Recovered identities")
	q.Commit = fastForwardCheckout(t, filepath.Join(f.dir, "source"), ".")
	state := retained["network"].State
	if state == planner.Creating {
		f.replanComponents(t, "blocked")
		checkoutDecisions(t, q, "filesystem=disk-1 noop", "blocked")
		return
	}
	if state != planner.Bound {
		c := f.resumeComponents(t, f.replanComponents(t, "network"), retained)
		d := testDriver()
		if state == "" {
			d.WriteIfAbsent = func(_ context.Context, a VolumeChange) (VolumeWrite, error) { return f.dispatchComponent(t, a), nil }
		}
		if err := c.ExecuteCheckout(t.Context(), d, q); err != nil {
			t.Fatal(err)
		}
		if got := f.inspectExport(t, "export:"+q.Commit); got.Components["network"] != (volumeIdentity{planner.Bound, "net-1"}) {
			t.Fatal("network recovery did not converge")
		}
	}
	f.checkDispatches(t, "filesystem\nnetwork\n")
	f.replanComponents(t, "attachment")
}
