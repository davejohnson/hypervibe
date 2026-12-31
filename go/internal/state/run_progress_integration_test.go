//go:build integration

package state

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"
)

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
		watch := func() <-chan *Run {
			done := make(chan *Run, 1)
			go func() {
				run, err := reader.Run(t.Context(), track)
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

		waiting := watch()
		start(t, first)
		check(waiting, first, "running", time.Second)
		check(watch(), first, "running", track.Wait)

		watching := watch()
		f.edit(t, database, `UPDATE runs SET status = 'failed', completed_at = '2026-01-01T00:01:00Z' WHERE id = ?`, first)
		start(t, retry)
		check(watching, first, "failed", time.Second)

		watching = watch()
		f.edit(t, database, `UPDATE runs SET receipts = '[{"step":"disk","status":"pending","timestamp":"2026-01-01T00:00:01Z"}]' WHERE id = ?`, retry)
		check(watching, retry, "running", time.Second)

		ctx, cancel := context.WithCancel(t.Context())
		go func() {
			synctest.Wait()
			cancel()
		}()
		if run, err := reader.Run(ctx, track); run != nil || !errors.Is(err, context.Canceled) {
			t.Fatalf("cancelled wait returned %+v, %v", run, err)
		}

		watching = watch()
		f.edit(t, database, "DELETE FROM runs WHERE id = ?", retry)
		if run := <-watching; run != nil {
			t.Fatalf("lost attempt replaced by %+v", run)
		}
	})
}
