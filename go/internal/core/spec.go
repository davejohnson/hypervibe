package core

import (
	"context"
	"strings"

	"github.com/davejohnson/hypervibe/go/internal/state"
)

type specInput struct {
	Project selector `json:"project" jsonschema:"Exact project name in this Git checkout."`
}

// A summary is intentionally distinct from an editable spec. It cannot be
// sent back as desired state or used as evidence of live ownership.
type checkout struct {
	Project struct {
		Name string `json:"name"`
	} `json:"project"`
	Summary state.RepositorySummary `json:"repositorySummary"`
}

func Spec() (ReadCommand, error) {
	reader := state.NewReader()
	return readCommand("spec", `Read this checkout's summary with {"project":"exact-name"}. No editable spec, live verification or changes.`,
		func(ctx context.Context, input specInput) Result {
			if input.Project == "" {
				return stop("VALIDATION", "Provide the exact project name in this checkout.", details{})
			}
			summary, err := reader.Project(ctx, string(input.Project))
			if err != nil {
				return stop("UNSUPPORTED", "Cannot safely match this checkout's spec and bindings to the requested project. Use the installed Hypervibe for full validation.", details{})
			}
			data := checkout{Summary: summary}
			data.Project.Name = string(input.Project)
			return Result{OK: true, Data: data}
		})
}

func (c checkout) text() string {
	lines := []string{c.Project.Name + " · checkout summary only"}
	if !c.Summary.BindingsFile {
		lines = append(lines, "No repository bindings file")
	}
	for _, env := range c.Summary.Environments {
		label := env.Name
		if env.Name != env.Key {
			label += " (key " + env.Key + ")"
		}
		line := label + " · " + env.Provider
		if env.Recorded {
			line += " · saved bindings"
		}
		lines = append(lines, line)
		for _, service := range env.Services {
			line := "  " + service.Name + " · " + service.WorkloadKind
			if service.HasServiceID {
				line += " · saved service ID"
			}
			lines = append(lines, line)
		}
	}
	return strings.Join(lines, "\n")
}
