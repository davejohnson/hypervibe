//go:build integration

package serviceplan_test

import (
	"bytes"
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"os/exec"
	"slices"
	"testing"
	"time"

	"github.com/davejohnson/hypervibe/go/internal/planner/serviceplan"
)

func TestPlansMatchTypeScript(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "../../../../test/runtime/service-plan.mjs")
	dir := t.TempDir()
	cmd.Env = []string{"HOME=" + dir, "USERPROFILE=" + dir, "HYPERVIBE_DATA_DIR=" + dir}
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("TypeScript service plans: %v\n%s", err, output)
	}
	var cases []struct {
		Name          string                    `json:"name"`
		Provider      string                    `json:"provider"`
		Observation   jsontext.Value            `json:"observation"`
		Invalid       map[string]jsontext.Value `json:"invalid"`
		Expected      jsontext.Value            `json:"expected"`
		Confirmations []string                  `json:"confirmations"`
	}
	if err := json.Unmarshal(output, &cases, json.RejectUnknownMembers(true)); err != nil {
		t.Fatal(err)
	}
	if len(cases) == 0 || cases[0].Name != "recorded Cloud Run plan" {
		t.Fatal("missing pinned Cloud Run recording")
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			plan, err := serviceplan.Preview(c.Provider, c.Observation)
			if err != nil {
				t.Fatal(err)
			}
			raw, err := json.Marshal(plan)
			if err != nil {
				t.Fatal(err)
			}
			actual := jsontext.Value(raw)
			if err := actual.Canonicalize(); err != nil {
				t.Fatal(err)
			}
			if err := c.Expected.Canonicalize(); err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(actual, c.Expected) {
				t.Fatalf("Go: %s\nTypeScript: %s", actual, c.Expected)
			}
			if ids := plan.Confirmations(); !slices.Equal(ids, c.Confirmations) {
				t.Fatalf("Go confirmations %v, TypeScript %v", ids, c.Confirmations)
			}
			for problem, invalid := range c.Invalid {
				if p, err := serviceplan.Preview(c.Provider, invalid); err == nil || len(p.Actions) != 0 {
					t.Errorf("accepted %s", problem)
				}
			}
			for _, other := range []string{"aws", "azure", "gcp", ""} {
				if other == c.Provider || len(plan.Actions) == 0 && other != "" {
					continue
				}
				if _, err := serviceplan.Preview(other, c.Observation); err == nil {
					t.Fatalf("accepted %s plan for provider %q", c.Provider, other)
				}
			}
		})
	}
}
