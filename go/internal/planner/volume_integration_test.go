//go:build integration

package planner_test

import (
	"bytes"
	"context"
	"encoding/json"
	"os/exec"
	"testing"
	"time"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

type proposal struct {
	Action  *planner.VolumeAction
	Blocker string
}

func describe(d planner.VolumeDecision) proposal {
	if action, ok := d.Action(); ok {
		return proposal{Action: &action}
	}
	return proposal{Blocker: d.Blocker()}
}

func TestVolumePlansMatchTypeScript(t *testing.T) {
	type result struct {
		replay
		proposal
	}
	var cases []result
	for _, r := range volumeReplays() {
		cases = append(cases, result{r, describe(singleDecision(t, r.run(t)))})
	}
	comparePlans(t, cases)
}

func TestVolumeDependenciesMatchTypeScript(t *testing.T) {
	type step struct {
		ID        string
		DependsOn []string
		proposal
	}
	type result struct {
		componentReplay
		Lookups   []string
		Decisions []step
	}
	var cases []result
	for _, r := range componentReplays() {
		decisions, reads := r.run(t)
		got := result{componentReplay: r, Lookups: reads}
		for _, d := range decisions.Steps() {
			got.Decisions = append(got.Decisions, step{d.ID, d.DependsOn, describe(d.Decision)})
		}
		cases = append(cases, got)
	}
	comparePlans(t, cases)
}

func TestVolumeReviewMatchesTypeScript(t *testing.T) {
	type result struct {
		reviewCase
		Confirmed []string
		Accepted  bool
	}
	original, _ := attachmentPlan().run(t)
	read := approved(review(t, original, scope()), attach)
	var cases []result
	for _, r := range reviewCases() {
		plan, _ := r.run(t)
		current := review(t, plan, r.Scope)
		resultPlan, err := plan.CheckApproval(t.Context(), r.Scope, read)
		cases = append(cases, result{r, current.Confirmations(), err == nil && len(resultPlan.Changes()) > 0})
	}
	comparePlans(t, cases)
}

func TestSingleVolumeReviewMatchesTypeScript(t *testing.T) {
	type result struct {
		replay
		Scope     planner.ReviewScope
		Confirmed []string
		Accepted  bool
	}
	inputs := singleReviewCases()
	read := approved(review(t, inputs[0].run(t), scope()), "volume:web")
	var cases []result
	for _, r := range inputs {
		plan := r.run(t)
		resultPlan, err := plan.CheckApproval(t.Context(), scope(), read)
		cases = append(cases, result{r, scope(), review(t, plan, scope()).Confirmations(), err == nil && len(resultPlan.Changes()) > 0})
	}
	comparePlans(t, cases)
}

func comparePlans(t *testing.T, cases any) {
	t.Helper()
	input, err := json.Marshal(cases)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "../../../test/runtime/volume-plan.mjs")
	dir := t.TempDir()
	cmd.Env = []string{"HOME=" + dir, "USERPROFILE=" + dir, "HYPERVIBE_DATA_DIR=" + dir}
	cmd.Stdin = bytes.NewReader(input)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("compare TypeScript service volume plans: %v\n%s", err, output)
	}
}
