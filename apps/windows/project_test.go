package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func captures(t *testing.T) map[string]json.RawMessage {
	t.Helper()
	raw, err := os.ReadFile("../macos/Tests/HypervibeCompanionCoreTests/Fixtures/current-core-refresh.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures map[string]struct{ Data json.RawMessage }
	if err = json.Unmarshal(raw, &fixtures); err != nil {
		t.Fatal(err)
	}
	return map[string]json.RawMessage{"spec": fixtures["spec"].Data, "runs": fixtures["runs"].Data, "health": fixtures["publicHealth"].Data, "ci status": fixtures["activity"].Data, "connections": fixtures["signIns"].Data}
}

func TestRefreshContract(t *testing.T) {
	fixtures := captures(t)
	var events []menuState
	call := func(_ context.Context, name string, input map[string]any, out any) error {
		if name != "spec" && input["project"] != "companion-refresh" {
			t.Fatalf("bad scope %s", name)
		}
		if name == "health" && (input["service"] != "web" || input["publicEndpointOnly"] != true || input["env"] != "production") {
			t.Fatal(input)
		}
		if name == "runs" && (input["action"] != "list" || input["env"] != "production") {
			t.Fatal(input)
		}
		if name == "connections" && input["view"] != "sign-ins" {
			t.Fatal(input)
		}
		if err := json.Unmarshal(fixtures[name], out); err != nil {
			t.Fatal(err)
		}
		if spec, ok := out.(*projectSpec); ok {
			spec.Spec.GitHub.Repository = "example/companion-refresh"
		}
		return nil
	}
	checkProject(t.Context(), call, "", func(s menuState) { events = append(events, s) })
	s := events[len(events)-1]
	if s.Checking || s.Target != "production" || s.Hosting != "Google Cloud · Needs access" || s.Health != "Web responding · 0 ms" || !strings.HasPrefix(s.Deploy, "Deploy succeeded") || !strings.HasPrefix(s.Merge, "PR #12 merged") {
		t.Fatal(s)
	}
	if s.Account != "Signed in as pat@example.org" || s.SignIn != "Sign out of Google Cloud" || s.SignInTo != "cloudrun" {
		t.Fatal(s)
	}
	if !slices.ContainsFunc(events, func(p menuState) bool { return p.Checking && p.Health == s.Health && p.Deploy == "" }) {
		t.Fatal("deployment history delayed the first health result")
	}
}

func TestSignInRow(t *testing.T) {
	all := map[string]signIn{"aws": {Status: "sign_in_needed", Account: "user/pat · 123456789012"}, "azure": {Status: "no_account"}}
	for provider, want := range map[string][3]string{
		"aws":     {"", "Sign in to AWS…", "aws"},
		"azure":   {"", "", ""},
		"gcp":     {"", "", ""},
		"railway": {"", "", ""},
	} {
		account, action, login := signInRow(provider, all)
		if got := [3]string{account, action, login}; got != want {
			t.Fatalf("%s: %v", provider, got)
		}
	}
}

func TestTargetSelection(t *testing.T) {
	yes, no := true, false
	live, preview, unknown := environment{Production: &yes}, environment{Production: &no}, environment{}
	handedOver := environment{Production: &yes, DomainTarget: &struct{ Environment string }{"prod-next"}}
	for _, tc := range []struct {
		name               string
		envs               map[string]environment
		primary, key, want string
	}{
		{"single", map[string]environment{"test": preview}, "", "", "test"},
		{"primary", map[string]environment{"blue": live, "green": live}, "green", "", "green"},
		{"production", map[string]environment{"prod": preview, "blue": live}, "", "", "blue"},
		{"unmarked", map[string]environment{"a": preview, "b": unknown}, "", "", "b"},
		{"first production by name", map[string]environment{"prod": live, "blue": live}, "", "", "blue"},
		{"address handed over", map[string]environment{"prod": handedOver, "prod-next": live}, "", "", "prod-next"},
		{"first by name", map[string]environment{"prod": unknown, "test": unknown}, "", "", "prod"},
		{"missing primary", map[string]environment{"prod": live, "test": preview}, "gone", "", "prod"},
		{"explicit", map[string]environment{"prod": live, "test": preview}, "prod", "test", "test"},
		{"renamed", map[string]environment{"blue": live, "test": preview}, "", "stable", "blue"},
		{"removed", map[string]environment{"test": preview}, "", "stable", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := projectSpec{EnvironmentKeys: map[string]string{"blue": "stable"}}
			p.Spec.Environments, p.Spec.PrimaryEnvironment = tc.envs, tc.primary
			if got := p.selectEnvironment(tc.key); got != tc.want {
				t.Errorf("got %q want %q", got, tc.want)
			}
		})
	}
}

func TestEnvironmentBoundary(t *testing.T) {
	spec := `{"project":{"name":"store"},"specSource":{"kind":"repo"},"spec":{"environments":{"a":{"services":{"private":{"public":false},"job":{"workloadKind":"worker"},"web":{}}},"b":{"services":{"other":{}}}}},"connections":{"required":[{"provider":"aws","environments":["b"],"status":"verified"}]}}`
	var commands []string
	call := func(_ context.Context, name string, in map[string]any, out any) error {
		commands = append(commands, name)
		if name == "spec" {
			return json.Unmarshal([]byte(spec), out)
		}
		// The sign-in list belongs to the project, not to one environment.
		if name != "connections" && (in["env"] != "a" || name == "health" && in["service"] != "web") {
			t.Fatal(in)
		}
		return errors.New("unavailable")
	}
	var state menuState
	capture := func(s menuState) { state = s }
	checkProject(t.Context(), call, "removed", capture)
	if !slices.Equal(commands, []string{"spec"}) || state.Target != "" {
		t.Fatal(commands, state)
	}
	checkProject(t.Context(), call, "", capture)
	if !slices.Equal(commands, []string{"spec", "spec", "connections", "health", "runs"}) || state.Health != "web · Check unavailable" || state.Deploy != "Deploy history unavailable" || strings.Contains(state.Hosting, "Verified") {
		t.Fatal(commands, state)
	}
}

func TestCancelledProjectCannotPublishLate(t *testing.T) {
	var r refresh
	started, finish := make(chan struct{}), make(chan struct{})
	stale := func(ctx context.Context, _ string, _ map[string]any, _ any) error {
		close(started)
		<-ctx.Done()
		return errors.New("cancelled")
	}
	var states []string
	r.start(t.Context(), stale, "", func(s menuState) { states = append(states, s.Health) })
	<-started
	r.start(t.Context(), func(_ context.Context, _ string, _ map[string]any, out any) error {
		return json.Unmarshal([]byte(`{"project":{"name":"new"},"specSource":{"kind":"repo"}}`), out)
	}, "", func(s menuState) {
		states = append(states, s.Health)
		if !s.Checking {
			close(finish)
		}
	})
	<-finish
	r.stop()
	if !slices.Equal(states, []string{"Reading project…", "Reading project…", "No environments yet"}) {
		t.Fatal(states)
	}
}

func TestRepoWithRealCLI(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
	entry, err := filepath.Abs("../../dist/index.js")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	folder := filepath.Join(dir, "project with spaces")
	t.Setenv("HOME", dir)
	t.Setenv("USERPROFILE", dir)
	t.Setenv("HYPERVIBE_DATA_DIR", filepath.Join(dir, "data"))
	t.Setenv("HYPERVIBE_DISABLE_REPO_SPEC", "0")
	if err := exec.CommandContext(t.Context(), "git", "init", "-q", folder).Run(); err != nil {
		t.Fatal(err)
	}
	if hasProject(folder) {
		t.Fatal("a blank repo cannot select a cached project")
	}
	if err := os.Mkdir(filepath.Join(folder, ".hypervibe"), 0700); err != nil {
		t.Fatal(err)
	}
	var capture struct{ Spec json.RawMessage }
	if err := json.Unmarshal(captures(t)["spec"], &capture); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folder, ".hypervibe", "spec.json"), capture.Spec, 0600); err != nil {
		t.Fatal(err)
	}
	var result menuState
	c := client{node: node, entrypoint: entry, folder: folder}
	checkProject(t.Context(), c.call, "", func(s menuState) { result = s })
	if !hasProject(folder) || result.Project != "companion-refresh" || result.Target != "production" || result.Health != "web · Check unavailable" || result.Checking {
		t.Fatal(result)
	}
	// The real engine answers the sign-in list; nothing is chosen in a fresh project, so no row is offered.
	var signIns map[string]signIn
	if err := c.call(t.Context(), "connections", map[string]any{"view": "sign-ins", "project": "companion-refresh"}, &signIns); err != nil || signIns["gcp"].Status != "no_account" || result.SignIn != "" {
		t.Fatal(err, signIns, result)
	}
	child := filepath.Join(folder, "nested")
	if err := os.MkdirAll(filepath.Join(child, ".hypervibe"), 0700); err != nil {
		t.Fatal(err)
	}
	other := strings.Replace(string(capture.Spec), "companion-refresh", "nested-preview", 1)
	if err := os.WriteFile(filepath.Join(child, ".hypervibe", "spec.json"), []byte(other), 0600); err != nil {
		t.Fatal(err)
	}
	c.folder = child
	var commands []string
	checkProject(t.Context(), func(ctx context.Context, name string, args map[string]any, out any) error {
		commands = append(commands, name)
		return c.call(ctx, name, args, out)
	}, "", func(s menuState) { result = s })
	if !slices.Equal(commands, []string{"spec"}) || result.Project != "" {
		t.Fatalf("nested selection ran %v against %q", commands, result.Project)
	}
}
