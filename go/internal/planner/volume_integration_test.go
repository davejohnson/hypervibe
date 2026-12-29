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

func TestVolumePlansMatchTypeScript(t *testing.T) {
	type result struct {
		replay
		Action  *planner.VolumeAction
		Blocker string
	}
	var cases []result
	for _, r := range volumeReplays() {
		decision := r.run(t)
		got := result{replay: r, Blocker: decision.Blocker()}
		if action, ok := decision.Action(); ok {
			got.Action = &action
		}
		cases = append(cases, got)
	}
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
