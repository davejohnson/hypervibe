package core

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/davejohnson/hypervibe/go/internal/state"
)

func candidate(t *testing.T) ReadCommand {
	t.Helper()
	t.Setenv("HYPERVIBE_DATA_DIR", t.TempDir())
	cmd, err := inspect(state.NewReader())
	if err != nil {
		t.Fatal(err)
	}
	return cmd
}

func TestRejectedInputNeverFallsBackToDiscovery(t *testing.T) {
	cmd := candidate(t)
	for _, raw := range []string{
		`null`, `[]`, `{} {}`, `{"Provider":"aws"}`, `{"provider":"azure","provider":"aws"}`,
		`{"provider":""}`, `{"provider":null}`, `{"scope":null}`, `{"provider":"aws","scope":" "}`,
		`{"provider":"aws","confirm":true}`, `{"provider":"aws","limit":0}`,
		`{"provider":"aws","limit":101}`, `{"provider":"aws","limit":null}`,
		`{"provider":"aws","limit":1.2}`, `{"provider":"aws","scope":"secret=fixture","limit":1}`,
		`{"provider":"cloudrun","scope":"glpat-aaaaaaaaaaaaaaaaaaaa"}`,
		`{"provider":"aws","scope":"other-project","limit":1}`,
		`{"region":"us-west-2"}`, `{"provider":"aws","region":"us-west-2"}`,
		`{"provider":"aws","region":"us-west-2","limit":1}`,
		`{"provider":"aws","resource":"connection","region":null}`,
		`{"provider":"aws","resource":"connection","region":"us-west-2","scope":"other-project"}`,
	} {
		r := cmd.Execute(t.Context(), []byte(raw))
		if r.OK || r.Data != nil || r.Error == nil || r.Error.Code != "VALIDATION" ||
			r.AgentInstruction.Action != "stop_and_report" || r.Error.Details.SuggestedCall != nil {
			t.Errorf("%s must stop without data or a retry, got %+v", raw, r)
		}
	}
}

func TestNoEchoOfRejectedSecrets(t *testing.T) {
	cmd := candidate(t)
	for _, key := range []string{"credentials", "scope"} {
		r := cmd.Execute(t.Context(), []byte(`{"provider":"cloudrun","limit":1,"`+key+`":"secret=fixture"}`))
		raw, err := json.Marshal(r)
		if err != nil {
			t.Fatal(err)
		}
		text, err := r.Text()
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(raw)+text, "secret=fixture") {
			t.Errorf("rejected %s leaked into the response", key)
		}
	}
}

func TestTokenInsideProjectIDCannotReachSetupOrRetry(t *testing.T) {
	cmd := candidate(t)
	for _, scope := range []string{
		"x-glpat-" + strings.Repeat("a", 20),
		"x-sk-ant-" + strings.Repeat("a", 16),
		"x-xoxb-" + strings.Repeat("a", 16),
	} {
		for _, extra := range []string{"", `,"limit":1`} {
			r := cmd.Execute(t.Context(), []byte(`{"provider":"cloudrun","scope":"`+scope+`"`+extra+`}`))
			if r.OK || r.Error.Code != "VALIDATION" || r.AgentInstruction.Action != "stop_and_report" ||
				r.Error.Details.SuggestedCall != nil || r.Error.Details.ConnectionSetup != nil {
				t.Error("a credential-like identifier reached an agent handoff")
			}
		}
	}
}

func checkInspectionStopped(t *testing.T, cmd ReadCommand, raw string) {
	t.Helper()
	r := cmd.Execute(t.Context(), []byte(raw))
	if r.OK || r.Error == nil || r.Error.Code != "UNSUPPORTED" || r.Error.Details.ConnectionSetup != nil ||
		r.AgentInstruction == nil || r.AgentInstruction.Action != "stop_and_report" || !strings.Contains(r.Error.Message, "Preserve the files") {
		t.Errorf("existing state must block %s without a new credential request", raw)
	}
}

func TestRecheckStateOnEachRequest(t *testing.T) {
	for _, name := range []string{"plugins.json", "hypervibe.db", "hypervibe.db-wal", "hypervibe.db-shm", "other"} {
		t.Run(name, func(t *testing.T) {
			cmd := candidate(t)
			dir := os.Getenv("HYPERVIBE_DATA_DIR")
			if !cmd.Execute(t.Context(), []byte("{}")).OK {
				t.Fatal("discovery failed in empty state")
			}
			files, err := os.ReadDir(dir)
			if err != nil || len(files) != 0 {
				t.Fatalf("discovery changed empty state: %v %v", files, err)
			}
			path := filepath.Join(dir, name)
			if err := os.WriteFile(path, []byte("untouched"), 0600); err != nil {
				t.Fatal(err)
			}
			checkInspectionStopped(t, cmd, "{}")
			checkInspectionStopped(t, cmd, `{"provider":"cloudrun"}`)
			if got, err := os.ReadFile(path); err != nil || string(got) != "untouched" {
				t.Errorf("state was changed: %v", err)
			}
		})
	}
}

func TestSetupStaysWithRequestedAccount(t *testing.T) {
	cmd := candidate(t)
	for _, tc := range []struct{ name, scope, method string }{
		{"aws", "123456789012", "sign-in"},
		{"azure", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "sign-in"},
		{"cloudrun", "fixture-project", "bootstrap"},
	} {
		r := cmd.Execute(t.Context(), []byte(`{"provider":"`+tc.name+`","scope":"`+tc.scope+`"}`))
		if r.OK || r.Error.Code != "MISSING_CONNECTION" || r.AgentInstruction.Action != "ask_user" {
			t.Fatalf("%s must ask before setup", tc.name)
		}
		s := r.Error.Details.ConnectionSetup
		if s == nil || string(s.Provider) != tc.name || string(s.Scope) != tc.scope || s.SetupMethod != tc.method {
			t.Errorf("wrong setup for %s: %+v", tc.name, s)
		}
	}
}
