//go:build integration

package state

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"
)

func TestPlanTypeMustBeText(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	f.edit(t, database, "UPDATE runs SET type = CAST(type AS BLOB) WHERE id = ?", f.First)
	q := RunQuery{Project: "test-app", Environment: "staging", PlanID: f.First}
	if run, err := NewReader().Run(t.Context(), q); err == nil || run != nil {
		t.Fatalf("binary plan type returned %+v, %v", run, err)
	}
}

func TestRunProgress(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	reader := NewReader()
	track := RunQuery{Project: "test-app", Environment: "staging", PlanID: f.First, Wait: 25 * time.Second}
	const first = "aaaaaaaa-bbbb-4ccc-8ddd-000000000001"
	const retry = "aaaaaaaa-bbbb-4ccc-8ddd-000000000002"
	start := func(t *testing.T, id string) {
		f.edit(t, database, `INSERT INTO runs (id, project_id, environment_id, type, status, plan, started_at)
			VALUES (?, ?, ?, 'apply', 'running', json_object('planRunId', ?), '2026-01-01T00:00:00Z')`,
			id, f.ProjectID, f.EnvironmentID, f.First)
	}
	synctest.Test(t, func(t *testing.T) {
		// Change the real database between snapshots, while the test clock is stopped.
		watch := func(q RunQuery) <-chan *Run {
			done := make(chan *Run, 1)
			go func() {
				run, err := reader.Run(t.Context(), q)
				if err != nil {
					t.Error(err)
				}
				done <- run
			}()
			synctest.Wait()
			return done
		}
		check := func(done <-chan *Run, id, status string, elapsed time.Duration) {
			t.Helper()
			before := time.Now()
			run := <-done
			if run == nil || run.ID != id || run.Status != status || time.Since(before) != elapsed {
				t.Fatalf("got %+v after %s, want %s %s after %s", run, time.Since(before), id, status, elapsed)
			}
		}

		check(watch(track), "", NoApply, track.Wait)
		waiting := watch(track)
		start(t, first)
		check(waiting, first, "running", time.Second)
		exact := RunQuery{Project: track.Project, Environment: track.Environment, RunID: first, Wait: track.Wait, AfterReceipt: new(0)}
		check(watch(exact), first, "running", exact.Wait)

		watching := watch(track)
		f.edit(t, database, `UPDATE runs SET status = 'failed', completed_at = '2026-01-01T00:01:00Z' WHERE id = ?`, first)
		start(t, retry)
		check(watching, first, "failed", time.Second)

		exact.RunID = retry
		watching = watch(exact)
		f.edit(t, database, `UPDATE runs SET receipts = '[{"step":"disk","status":"pending","timestamp":"2026-01-01T00:00:01Z"}]' WHERE id = ?`, retry)
		check(watching, retry, "running", time.Second)
		check(watch(exact), retry, "running", 0)

		ctx, cancel := context.WithCancel(t.Context())
		go func() {
			synctest.Wait()
			cancel()
		}()
		if run, err := reader.Run(ctx, track); run != nil || !errors.Is(err, context.Canceled) {
			t.Fatalf("cancelled wait returned %+v, %v", run, err)
		}

		watching = watch(track)
		f.edit(t, database, "DELETE FROM runs WHERE id = ?", retry)
		if run := <-watching; run != nil {
			t.Fatalf("lost attempt replaced by %+v", run)
		}

		track.PlanID = f.Second
		waiting = watch(track)
		f.edit(t, database, "UPDATE environments SET name = 'old' WHERE id = ?", f.EnvironmentID)
		f.edit(t, database, "UPDATE environments SET name = 'staging' WHERE id = ?", f.Other)
		f.edit(t, database, "UPDATE runs SET environment_id = ? WHERE id = ?", f.Other, f.Second)
		if run := <-waiting; run != nil {
			t.Fatalf("same name hid a different environment: %+v", run)
		}
	})
}
