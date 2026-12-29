// Package core owns the commands shared by the candidate CLI and MCP server.
package core

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/google/jsonschema-go/jsonschema"
)

// A read command has no confirmation or apply path. Both transports use the
// same decoder, including when the MCP client sends an undeclared argument.
type ReadCommand struct {
	Name, Description string
	Schema            *jsonschema.Schema
	Execute           func(context.Context, []byte) Result
}

func readCommand[T any](name, description string, handle func(context.Context, T) Result) (ReadCommand, error) {
	schema, err := jsonschema.For[T](nil)
	if err != nil {
		return ReadCommand{}, fmt.Errorf("derive %s input schema: %w", name, err)
	}
	return ReadCommand{
		Name: name, Description: description, Schema: schema,
		Execute: func(ctx context.Context, raw []byte) Result {
			var input *T
			if err := json.Unmarshal(raw, &input, json.RejectUnknownMembers(true)); err != nil || input == nil {
				return stop("VALIDATION", "Use one JSON object with valid "+name+" fields.", details{})
			}
			return handle(ctx, *input)
		},
	}, nil
}

const inspectName = "inspect"

func Inspect() (ReadCommand, error) {
	providers := map[selector]provider{
		"cloudrun": {"GCP Cloud Run", "bootstrap", regexp.MustCompile(`^[a-z][a-z0-9-]{4,28}[a-z0-9]$`)},
		"aws":      {"Amazon Web Services", "sign-in", regexp.MustCompile(`^[0-9]{12}$`)},
		"azure":    {"Microsoft Azure", "sign-in", regexp.MustCompile(`(?i)^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$`)},
	}
	// These token patterns from redact-sensitive-string.ts also fit inside
	// cloud project IDs. Reject the whole target instead of rewriting its scope.
	catalog := registry{providers, regexp.MustCompile(`\b(glpat-[a-z0-9-]{20,}|(sk-ant-|xox[abprs]-)[a-z0-9-]{16,})`)}
	return readCommand(inspectName, "List available cloud providers in a fresh data directory. "+
		"This read-only Go candidate cannot open existing state or contact providers.", catalog.inspect)
}

type inspectInput struct {
	Provider selector `json:"provider,omitempty" jsonschema:"Omit all fields to discover providers."`
	Scope    selector `json:"scope,omitempty" jsonschema:"Google project ID, AWS account ID or Azure subscription ID."`
	Resource selector `json:"resource,omitempty" jsonschema:"Only connection is supported."`
	Limit    limit    `json:"limit,omitempty" jsonschema:"List operations only. Omit for a connection."`
}

// Explicitly blank or null selectors must never select a broader operation.
type selector string

func (s *selector) UnmarshalJSON(raw []byte) error {
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return err
	}
	if value == "" || value != strings.TrimSpace(value) {
		return errors.New("invalid selector")
	}
	*s = selector(value)
	return nil
}

type limit int

func (l *limit) UnmarshalJSON(raw []byte) error {
	var value int
	if err := json.Unmarshal(raw, &value); err != nil {
		return err
	}
	if value < 1 || value > 100 {
		return errors.New("limit outside 1 to 100")
	}
	*l = limit(value)
	return nil
}

type provider struct {
	displayName string
	setupMethod string
	scope       *regexp.Regexp
}

type registry struct {
	byName map[selector]provider
	token  *regexp.Regexp
}

func (providers registry) names() []selector {
	return slices.Sorted(maps.Keys(providers.byName))
}

func (providers registry) inspect(ctx context.Context, input inspectInput) Result {
	if input.Provider == "" {
		var selectors []string
		if input.Scope != "" {
			selectors = append(selectors, "scope")
		}
		if input.Resource != "" {
			selectors = append(selectors, "resource")
		}
		if input.Limit != 0 {
			selectors = append(selectors, "limit")
		}
		if len(selectors) > 0 {
			return stop("VALIDATION", "Choose a provider for these selectors.", details{Selectors: selectors})
		}
	}
	if ctx.Err() != nil {
		return stop("INTERNAL", "Inspection was cancelled.", details{})
	}
	if !freshState() {
		return stop("UNSUPPORTED", "Cannot establish fresh local state. Use the installed Hypervibe to inspect existing connections and plugins.", details{})
	}
	if input.Provider == "" {
		return discovery(providers)
	}
	p, ok := providers.byName[input.Provider]
	if !ok {
		return stop("VALIDATION", "Choose one of the available providers.", details{Providers: providers.names()})
	}
	// Only typed account identifiers may be echoed in setup and retry inputs.
	if scope := string(input.Scope); scope != "" && (!p.scope.MatchString(scope) || providers.token.MatchString(scope)) {
		return stop("VALIDATION", "Use a cloud account or project identifier for this provider.", details{})
	}
	if input.Resource != "" && input.Resource != "connection" {
		return stop("UNSUPPORTED", "Only connection inspection is available.", details{})
	}
	if input.Limit != 0 {
		return correction(connectionInput{Provider: input.Provider, Scope: input.Scope, Resource: input.Resource})
	}
	return missing(setup{input.Provider, input.Scope, p.displayName, p.setupMethod})
}

// A database, configured plugins or an unreadable path cannot establish
// missing access. Recheck each request since an MCP session can outlive setup.
func freshState() bool {
	dir := strings.TrimSpace(os.Getenv("HYPERVIBE_DATA_DIR"))
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return false
		}
		dir = filepath.Join(home, ".hypervibe")
	}
	info, err := os.Lstat(dir)
	if errors.Is(err, os.ErrNotExist) {
		return true
	}
	if err != nil || !info.IsDir() {
		return false
	}
	files, err := os.ReadDir(dir)
	return err == nil && len(files) == 0
}
