package main

import (
	"cmp"
	"context"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"
)

// Only the fields displayed in the menu cross the command boundary.
type environment struct {
	Production *bool
	// Set while this environment is paused and its address serves another one.
	DomainTarget *struct{ Environment string }
	Hosting      struct{ Provider string }
	Services   map[string]struct {
		WorkloadKind string
		Public       *bool
	}
}

type projectSpec struct {
	Project    struct{ Name, GitRemoteURL string }
	SpecSource struct{ Kind, Path string }
	Spec       struct {
		PrimaryEnvironment string
		Environments       map[string]environment
		GitHub             struct{ Repository string }
	}
	EnvironmentKeys map[string]string
	Connections     struct {
		Required []struct {
			Provider, Status string
			Environments     []string
		}
	}
}

func (p projectSpec) key(name string) string {
	return cmp.Or(p.EnvironmentKeys[name], name)
}

// Mirror the Mac companion: open on the primary environment, else the
// production that still receives its visitors, else the first by name. An explicit but missing selection must not silently
// start probing a different environment.
func (p projectSpec) selectEnvironment(selected string) string {
	envs := p.Spec.Environments
	if selected != "" {
		for name := range envs {
			if p.key(name) == selected {
				return name
			}
		}
		return ""
	}
	if _, ok := envs[p.Spec.PrimaryEnvironment]; ok {
		return p.Spec.PrimaryEnvironment
	}
	rank := func(name string) int {
		switch production := envs[name].Production; {
		case production == nil:
			return 2
		case *production && envs[name].DomainTarget == nil:
			return 0
		case *production:
			return 1
		}
		return 3
	}
	names := slices.Sorted(maps.Keys(envs))
	slices.SortStableFunc(names, func(a, b string) int { return rank(a) - rank(b) })
	if len(names) == 0 {
		return ""
	}
	return names[0]
}

func (p projectSpec) hosting(name string) string {
	provider := p.Spec.Environments[name].Hosting.Provider
	brand := map[string]string{"cloudrun": "Google Cloud", "gcp": "Google Cloud", "aws": "AWS", "azure": "Azure", "railway": "Railway"}
	state := "Not checked"
	for _, c := range p.Connections.Required {
		if c.Provider != provider || !slices.Contains(c.Environments, name) {
			continue
		}
		switch c.Status {
		case "missing":
			return cmp.Or(brand[provider], provider) + " · Needs access"
		case "verified":
			if state == "Not checked" {
				state = "Verified"
			}
		default:
			state = "Unverified"
		}
	}
	return cmp.Or(brand[provider], provider, "Hosting") + " · " + state
}

// How the project's chosen cloud account stands on this computer, as hv_connections view="sign-ins" reports it.
type signIn struct{ Status, Account string }

// The sign-in row for an environment's cloud: who is signed in, and the one action on offer.
// Being signed out is not a problem with the app, so it reads as an offer, not a warning.
func signInRow(provider string, all map[string]signIn) (account, action, login string) {
	cloud, ok := map[string]struct{ key, login, name string }{
		"cloudrun": {"gcp", "cloudrun", "Google Cloud"}, "gcp": {"gcp", "cloudrun", "Google Cloud"},
		"aws": {"aws", "aws", "AWS"}, "azure": {"azure", "azure", "Azure"},
	}[provider]
	if !ok {
		return "", "", ""
	}
	switch state := all[cloud.key]; state.Status {
	case "signed_in":
		return "Signed in as " + state.Account, "Sign out of " + cloud.name, cloud.login
	case "sign_in_needed":
		return "", "Sign in to " + cloud.name + "…", cloud.login
	}
	return "", "", ""
}

type menuState struct {
	Project, Target, Health, Hosting, Deploy, Merge string
	// Account names who is signed in. SignIn is the action offered for the cloud SignInTo; SignedIn says which way it goes.
	Account, SignIn, SignInTo string
	Choices                   []string
	Keys                      map[string]string
	Checking                  bool
	Checked                   time.Time
}

type command func(context.Context, string, map[string]any, any) error

func checkProject(ctx context.Context, call command, selected string, publish func(menuState)) {
	var p projectSpec
	if err := call(ctx, "spec", map[string]any{}, &p); err != nil || p.Project.Name == "" || p.SpecSource.Kind != "repo" {
		publish(menuState{Health: "Cannot read settings · Check the project root"})
		return
	}
	s := menuState{Project: p.Project.Name, Choices: slices.Sorted(maps.Keys(p.Spec.Environments)), Keys: p.EnvironmentKeys, Target: p.selectEnvironment(selected)}
	if s.Target == "" {
		s.Health = "Environment removed · Choose another"
		if len(s.Choices) == 0 {
			s.Health = "No environments yet"
		}
		publish(s)
		return
	}
	s.Hosting = p.hosting(s.Target)
	var signIns map[string]signIn
	// The rows are hidden when the list cannot be read: an older engine has no such view.
	if call(ctx, "connections", map[string]any{"view": "sign-ins", "project": s.Project}, &signIns) == nil {
		s.Account, s.SignIn, s.SignInTo = signInRow(p.Spec.Environments[s.Target].Hosting.Provider, signIns)
	}
	s.Checking = true
	s.Health = "Checking public services…"
	publish(s)
	env := p.Spec.Environments[s.Target]
	var services []string
	for name, svc := range env.Services {
		if cmp.Or(svc.WorkloadKind, "web") == "web" && (svc.Public == nil || *svc.Public) {
			services = append(services, name)
		}
	}
	slices.Sort(services)
	s.Health = "No public web services"
	var responding int
	var problem string
	for i, name := range services {
		if ctx.Err() != nil {
			return
		}
		var result struct {
			Service string
			Check   struct {
				OK        *bool
				LatencyMs *int
				Status    int
			}
		}
		args := map[string]any{"project": s.Project, "env": s.Target, "service": name, "publicEndpointOnly": true, "timeoutMs": 8000}
		err := call(ctx, "health", args, &result)
		s.Health = fmt.Sprintf("Checking %d of %d services…", i+1, len(services))
		switch {
		case err != nil || result.Service != name || result.Check.OK == nil:
			if problem == "" {
				problem = name + " · Check unavailable"
			}
		case !*result.Check.OK:
			problem = name + " · Not responding"
			if result.Check.Status > 0 {
				problem = fmt.Sprintf("%s · HTTP %d", name, result.Check.Status)
			}
		default:
			responding++
			if len(services) == 1 {
				s.Health = "Web responding"
				if ms := result.Check.LatencyMs; ms != nil {
					s.Health += fmt.Sprintf(" · %d ms", *ms)
				}
			} else if responding == len(services) {
				s.Health = fmt.Sprintf("All %d services responding", responding)
			}
		}
		if problem != "" {
			s.Health = problem
		}
		s.Checked = time.Now()
		publish(s)
	}
	if ctx.Err() != nil {
		return
	}
	s.Deploy = "Checking deployments…"
	publish(s)
	s.Deploy, s.Merge = activity(ctx, call, s.Project, s.Target, p.Spec.GitHub.Repository != "" || strings.Contains(strings.ToLower(p.Project.GitRemoteURL), "github.com"))
	s.Checking = false
	publish(s)
}

func activity(ctx context.Context, call command, project, target string, github bool) (string, string) {
	var runs struct {
		Runs []struct {
			Project, Environment, Type, Status string
			StartedAt, CompletedAt             time.Time
		}
	}
	var latest time.Time
	var deploy, merge string
	consider := func(env, status string, at time.Time) {
		if env == target && status != "" && at.After(latest) {
			latest = at
			deploy = "Deploy " + status + " · " + at.Local().Format("Jan 2, 15:04")
		}
	}
	err := call(ctx, "runs", map[string]any{"action": "list", "project": project, "env": target, "limit": 10}, &runs)
	partial := err != nil || runs.Runs == nil
	if !partial {
		for _, run := range runs.Runs {
			if run.Project == project && run.Type == "deploy" {
				consider(run.Environment, run.Status, cmp.Or(run.CompletedAt, run.StartedAt))
			}
		}
	}
	if github && ctx.Err() == nil {
		var data struct {
			Activity struct {
				Merges []struct {
					Number int
					At     time.Time
				}
				Releases []struct {
					Environment, Status string
					At                  time.Time
				}
			}
		}
		err := call(ctx, "ci status", map[string]any{"project": project, "include": []string{"activity"}}, &data)
		partial = partial || err != nil || data.Activity.Releases == nil
		merge = "Merge history unavailable"
		if err == nil {
			for _, release := range data.Activity.Releases {
				consider(release.Environment, release.Status, release.At)
			}
			if data.Activity.Merges != nil {
				merge = "No recent merges"
				if len(data.Activity.Merges) > 0 {
					pr := data.Activity.Merges[0]
					merge = fmt.Sprintf("PR #%d merged · %s", pr.Number, pr.At.Local().Format("Jan 2, 15:04"))
				}
			}
		}
	}
	if partial {
		if deploy == "" {
			return "Deploy history unavailable", merge
		}
		deploy += " (partial)"
	}
	return cmp.Or(deploy, "No recent deploys"), merge
}
