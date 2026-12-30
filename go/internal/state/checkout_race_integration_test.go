//go:build integration && (linux || darwin)

package state

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

type createRace struct {
	Fixture            applyFixture
	Scope              CheckoutVolume
	Upstream, Provider string
	Scenario           string
}

func readDiskOwner(t *testing.T, path string) VolumeAttempt {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var owner VolumeAttempt
	if err := json.Unmarshal(raw, &owner); err != nil {
		t.Fatal(err)
	}
	return owner
}

// Both workers have observed absence and saved intent before the parent
// releases either. Linking a complete record is the test provider's atomic
// create-if-absent for the one native mount these operators share.
func TestCheckoutCreateWorker(t *testing.T) {
	if os.Getenv("HV_TEST_WORKER") != "checkout-create" {
		return
	}
	var input createRace
	decoder := json.NewDecoder(os.Stdin)
	if err := decoder.Decode(&input); err != nil {
		t.Fatal(err)
	}
	f, q := &input.Fixture, input.Scope
	f.dir = os.Getenv("HYPERVIBE_DATA_DIR")
	q.PublishedHead = fixturePublishedHead(input.Upstream)
	c := f.executionClaim(t, f.First, "")
	d := testDriver()
	var called, won bool
	d.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		if called {
			t.Fatal("retried the conditional create")
		}
		called = true
		attempt := change.Attempt()
		if attempt != (VolumeAttempt{AccountID: q.AccountID, Target: q.Target, RunID: c.ID()}) {
			t.Fatal("wrong native mount or owner")
		}
		candidate := filepath.Join(input.Provider, c.ID())
		raw, err := json.Marshal(attempt)
		if err != nil {
			t.Fatal(err)
		}
		writeCheckoutFile(t, candidate, raw)
		if _, err := fmt.Fprintln(os.Stdout, c.ID()); err != nil {
			t.Fatal(err)
		}
		var release bool
		if err := decoder.Decode(&release); err != nil || !release {
			t.Fatalf("create barrier: %v", err)
		}
		disk := filepath.Join(input.Provider, "disk")
		err = os.Link(candidate, disk)
		if err != nil && !errors.Is(err, os.ErrExist) {
			t.Fatal(err)
		}
		won = err == nil
		if won && input.Scenario == "lost response" {
			return VolumeWrite{}, context.DeadlineExceeded
		}
		if !won && input.Scenario == "refusal" {
			return attempt.Refused(), nil
		}
		// Replay the original success even to a different requester.
		return readDiskOwner(t, disk).Acknowledged("disk-1"), nil
	}
	err := c.ExecuteCheckout(t.Context(), d, q)
	if !called {
		t.Fatalf("create was never attempted: %v", err)
	}
	if won && input.Scenario != "lost response" && err != nil {
		t.Fatal(err)
	}
	if !won && err == nil {
		t.Fatal("both checkouts claimed the same create")
	}
}

func TestCheckoutSimultaneousCreates(t *testing.T) {
	for _, scenario := range []string{"refusal", "replay", "lost response"} {
		t.Run(scenario, func(t *testing.T) {
			a, b := independentCheckouts(t)
			a.q.Components, b.q.Components = nil, nil
			provider := t.TempDir()
			ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
			defer cancel()
			left := a.startCreate(t, ctx, provider, scenario)
			right := b.startCreate(t, ctx, provider, scenario)
			for _, worker := range []*createWorker{left, right} {
				if err := json.NewEncoder(worker.in).Encode(true); err != nil {
					t.Fatal(err)
				}
			}
			for _, worker := range []*createWorker{left, right} {
				out, err := io.ReadAll(worker.out)
				if err != nil {
					t.Fatal(err)
				}
				if err := worker.cmd.Wait(); err != nil {
					t.Fatalf("worker: %v %s %s", err, out, &worker.stderr)
				}
			}
			owner := readDiskOwner(t, filepath.Join(provider, "disk"))
			if left.id == right.id {
				t.Fatal("expected distinct creates")
			}
			if owner.RunID == right.id {
				a, b, left, right = b, a, right, left
			}
			if owner.RunID != left.id {
				t.Fatal("disk was created by neither approval")
			}
			if scenario == "lost response" {
				a.checkUnresolvedCreate(t, left.id)
				b.checkUnresolvedCreate(t, right.id)
				return
			}
			a.use(t)
			a.checkSteps(t, left.id, "succeeded", false, "volume:web pending", "volume:web success")
			if got := a.inspectExport(t, "export:"+a.q.Commit); got.Identity != (volumeIdentity{planner.Bound, "disk-1"}) {
				t.Fatal("winner lost its binding")
			}
			if scenario == "replay" {
				b.checkUnresolvedCreate(t, right.id)
				return
			}
			b.use(t)
			b.checkSteps(t, right.id, "failed", false, "volume:web pending", "volume:web failure")
			if b.volume(t, false).Web.Identity.State != "" {
				t.Fatal("confirmed losing write kept an intent")
			}
			a.publish(t)
			b.pull(t)
			b.db = b.open(t)
			b.importVolume(t)
			if b.volume(t, false).Next != "noop" {
				t.Fatal("import scheduled another create")
			}
		})
	}
}

func (p *volumeOperator) checkUnresolvedCreate(t *testing.T, run string) {
	t.Helper()
	p.use(t)
	p.checkSteps(t, run, "failed", true, "volume:web pending")
	got := p.inspectExport(t, "export:"+p.q.Commit)
	if got.Identity != (volumeIdentity{State: planner.Creating}) || p.volume(t, false).Next != "blocked" {
		t.Fatal("uncertain attempt acquired an ID or could retry")
	}
}

type createWorker struct {
	cmd    *exec.Cmd
	in     io.WriteCloser
	out    io.ReadCloser
	stderr bytes.Buffer
	id     string
}

func (p *volumeOperator) startCreate(t *testing.T, ctx context.Context, provider, scenario string) *createWorker {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestCheckoutCreateWorker$")
	cmd.Dir = p.app
	cmd.Env = []string{"HOME=" + p.dir, "HYPERVIBE_DATA_DIR=" + p.dir, "PATH=" + os.Getenv("PATH"), "HV_TEST_WORKER=checkout-create"}
	w := &createWorker{cmd: cmd}
	cmd.Stderr = &w.stderr
	if w.in, err = cmd.StdinPipe(); err != nil {
		t.Fatal(err)
	}
	if w.out, err = cmd.StdoutPipe(); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if cmd.ProcessState == nil {
			if err := cmd.Wait(); err != nil {
				t.Errorf("unfinished worker: %v %s", err, &w.stderr)
			}
		}
	})
	if err := json.NewEncoder(w.in).Encode(createRace{*p.applyFixture, p.q, p.upstream, provider, scenario}); err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Fscanln(w.out, &w.id); err != nil {
		t.Fatal(err)
	}
	return w
}
