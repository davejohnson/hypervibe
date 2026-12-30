//go:build integration && opentofu && (linux || darwin)

package state

import (
	"context"
	"crypto/rand"
	"encoding/json/v2"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/davejohnson/hypervibe/go/internal/opentofu"
)

func TestNativeCloudRunApproval(t *testing.T) {
	dir := t.TempDir()
	key := rand.Text() + rand.Text()
	ctx, cancel := context.WithTimeout(t.Context(), 6*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "node_modules/vitest/vitest.mjs", "run",
		"src/adapters/engine/opentofu/__tests__/cloud-run-scaling-plan.test.ts")
	cmd.Dir = "../../.."
	cmd.Env = append(os.Environ(), "HYPERVIBE_TEST_CLOUD_RUN_DIR="+dir, "HYPERVIBE_TEST_CLOUD_RUN_KEY="+key)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("pinned provider fixture: %v\n%s", err, strings.ReplaceAll(string(output), key, "[redacted]"))
	}
	raw, err := os.ReadFile(filepath.Join(dir, "workspace.json"))
	if err != nil {
		t.Fatal(err)
	}
	var w opentofu.Workspace
	if err := json.Unmarshal(raw, &w); err != nil || !strings.HasPrefix(w.Directory, dir+string(os.PathSeparator)) {
		t.Fatal("missing private engine workspace")
	}
	plan := filepath.Join(w.Directory, "scaling.tfplan")
	// The shipping recorder and browser must each accept the native bytes.
	for _, tc := range []struct{ variant, rejection string }{
		{"original", ""},
		{"operation", "action differs"},
		{"different-project", "inspection failed"},
		{"wrong-key", "inspection failed"},
	} {
		t.Run(tc.variant, func(t *testing.T) {
			_, target := seedCloudRun(t, map[string]string{"variant": tc.variant, "binaryPlan": plan})
			passphrase := key
			if tc.variant == "wrong-key" {
				passphrase = rand.Text() + rand.Text()
			}
			err := NewReader().CheckCloudRunApproval(t.Context(), target, w.CloudRunInspector(passphrase))
			if tc.rejection == "" && err != nil {
				t.Fatal(err)
			}
			if tc.rejection != "" && (err == nil || !strings.Contains(err.Error(), tc.rejection)) {
				t.Fatalf("expected %q, got %v", tc.rejection, err)
			}
		})
	}
}
