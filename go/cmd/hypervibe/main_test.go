package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLILeavesFreshStateUntouched(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	t.Setenv("HYPERVIBE_DATA_DIR", dir)
	for _, tc := range []struct {
		args   string
		input  string
		status int
		want   string
	}{
		{"--help", "", 0, "hypervibe inspect"},
		{"--version", "", 0, "0.0.0-go.dev"},
		{"inspect --help", "", 0, "--input -"},
		{"spec --help", "", 0, "hypervibe spec --input -"},
		{"spec --json", "", 1, "VALIDATION"},
		{"spec --input -", `{"project":"demo","replace":true}`, 1, "stop"},
		{"inspect", "", 0, "GCP Cloud Run"},
		{"inspect --input -", `{"provider":"cloudrun","scope":"fixture-project"}`, 1, "fixture-project"},
		{"inspect --input -", `{"provider":"cloudrun","scope":"fixture-project"}`, 1, "bootstrap"},
		{"inspect --input -", `{"provider":"cloudrun","scope":"fixture-project","limit":1}`, 1, `{"command":"hv_inspect","input":{"provider":"cloudrun","scope":"fixture-project"}}`},
		{"inspect --json --input -", `{"provider":"aws","scope":"123456789012"}`, 1, "MISSING_CONNECTION"},
		{"inspect --json --input -", `{"provider":"aws","resource":"database","region":"us-west-2"}`, 1, "stop_and_report"},
		{"inspect --json --input -", `{}` + "\n" + `{}`, 1, "VALIDATION"},
		{"inspect --json --input -", "", 1, "VALIDATION"},
	} {
		var output bytes.Buffer
		status, err := run(t.Context(), strings.Fields(tc.args), strings.NewReader(tc.input), &output)
		if err != nil || status != tc.status || !strings.Contains(output.String(), tc.want) {
			t.Errorf("%s got %d, %v, %s", tc.args, status, err, output.String())
		}
	}
	if _, err := os.Lstat(dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected no local state, got %v", err)
	}
}

func TestCLIRejectsAmbiguousOrUnsupportedRequests(t *testing.T) {
	for _, args := range []string{"apply", "mcp extra", "inspect --input - --input -", "inspect --confirm", "inspect --provder aws"} {
		var output bytes.Buffer
		status, err := run(t.Context(), strings.Fields(args), strings.NewReader("{}"), &output)
		if status != 2 || err == nil || output.Len() != 0 {
			t.Errorf("%s ran despite a usage error: %d, %v, %s", args, status, err, output.String())
		}
	}
}
