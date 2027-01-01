package core

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/davejohnson/hypervibe/go/internal/state"
)

type Result struct {
	OK               bool         `json:"ok"`
	Data             readData     `json:"data,omitempty"`
	Error            *failure     `json:"error,omitempty"`
	AgentInstruction *instruction `json:"agentInstruction,omitempty"`
}

type readData interface {
	text() string
}

type catalog struct {
	Providers []entry `json:"providers"`
}

type entry struct {
	Provider        selector           `json:"provider"`
	DisplayName     string             `json:"displayName"`
	Category        string             `json:"category"`
	Resources       []string           `json:"resources"`
	InspectionModes []mode             `json:"inspectionModes"`
	Connections     []state.Connection `json:"connections"`
}

type mode struct {
	Mode         string   `json:"mode"`
	Resource     string   `json:"resource"`
	Default      bool     `json:"default"`
	Required     []string `json:"required"`
	Optional     []string `json:"optional"`
	AcceptsLimit bool     `json:"acceptsLimit"`
}

type failure struct {
	Code    string  `json:"code"`
	Message string  `json:"message"`
	Details details `json:"details"`
}

type details struct {
	Selectors       []string   `json:"selectors,omitempty"`
	Providers       []selector `json:"providers,omitempty"`
	SuggestedCall   *retry     `json:"suggestedCall,omitempty"`
	ConnectionSetup *setup     `json:"connectionSetup,omitempty"`
}

type instruction struct {
	Action  string `json:"action"`
	Message string `json:"message"`
}

// A connection retry cannot carry a region, limit, credentials, or approval.
type connectionInput struct {
	Provider selector `json:"provider"`
	Scope    selector `json:"scope,omitempty"`
	Resource selector `json:"resource,omitempty"`
}

type retry struct {
	Command string          `json:"command"`
	Input   connectionInput `json:"input"`
}

type setup struct {
	Provider    selector `json:"provider"`
	Scope       selector `json:"scope,omitempty"`
	DisplayName string   `json:"displayName"`
	SetupMethod string   `json:"setupMethod"`
}

func discovery(providers registry, saved map[string][]state.Connection) Result {
	data := &catalog{}
	for _, name := range providers.names() {
		connections := saved[string(name)]
		if saved == nil {
			connections = []state.Connection{}
		}
		data.Providers = append(data.Providers, entry{
			Provider: name, DisplayName: providers.byName[name].displayName, Category: "deployment", Resources: []string{"connection"},
			InspectionModes: []mode{{
				Mode: "connection", Resource: "connection", Default: true,
				Required: []string{"provider"}, Optional: []string{"resource", "scope"},
			}},
			Connections: connections,
		})
	}
	return Result{OK: true, Data: data}
}

func stop(code, message string, d details) Result {
	return Result{
		Error:            &failure{code, message, d},
		AgentInstruction: &instruction{"stop_and_report", "Explain the problem and stop. Do not broaden the request."},
	}
}

func correction(input connectionInput) Result {
	return Result{
		Error: &failure{"VALIDATION", "Connection inspection does not accept a region or limit.", details{
			SuggestedCall: &retry{"hv_" + inspectName, input},
		}},
		AgentInstruction: &instruction{"continue", "Retry hv_inspect once with exactly the suggested input."},
	}
}

func missing(p setup) Result {
	return Result{
		Error: &failure{"MISSING_CONNECTION", "No saved connection for " + p.DisplayName + ".", details{
			ConnectionSetup: &p,
		}},
		AgentInstruction: &instruction{"ask_user", "Stop and ask the user to connect through the installed Hypervibe. Do not request credentials in chat."},
	}
}

func (r Result) Text() (string, error) {
	var lines []string
	var call any
	if r.Error != nil {
		lines = []string{r.Error.Message, r.AgentInstruction.Message}
		if retry := r.Error.Details.SuggestedCall; retry != nil {
			call = retry
		}
		if setup := r.Error.Details.ConnectionSetup; setup != nil {
			target := setup.DisplayName
			if setup.Scope != "" {
				target += " · " + string(setup.Scope)
			}
			lines = append(lines, target+" · "+setup.SetupMethod)
		}
	} else {
		lines = []string{r.Data.text()}
		if r.AgentInstruction != nil {
			lines = append(lines, r.AgentInstruction.Message)
		}
		if p, ok := r.Data.(runProgress); ok && p.SuggestedCall != nil {
			call = p.SuggestedCall
		}
	}
	if call != nil {
		raw, err := json.Marshal(call)
		if err != nil {
			return "", fmt.Errorf("format suggested call: %w", err)
		}
		lines = append(lines, string(raw))
	}
	return strings.Join(lines, "\n"), nil
}

func (c catalog) text() string {
	var lines []string
	for _, p := range c.Providers {
		label := string(p.Provider) + " · " + p.DisplayName
		if len(p.Connections) == 0 {
			lines = append(lines, label+" · no saved connection")
		}
		for _, c := range p.Connections {
			scope := "global"
			if c.Scope != nil {
				scope = *c.Scope
			}
			lines = append(lines, label+" · "+scope+" · saved status "+c.Status)
		}
	}
	return strings.Join(lines, "\n")
}
