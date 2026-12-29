package core

import (
	"encoding/json"
	"fmt"
	"strings"
)

type Result struct {
	OK               bool         `json:"ok"`
	Data             *catalog     `json:"data,omitempty"`
	Error            *failure     `json:"error,omitempty"`
	AgentInstruction *instruction `json:"agentInstruction,omitempty"`
}

type catalog struct {
	Providers []entry `json:"providers"`
}

type entry struct {
	Provider        selector   `json:"provider"`
	DisplayName     string     `json:"displayName"`
	Category        string     `json:"category"`
	Resources       []string   `json:"resources"`
	InspectionModes []mode     `json:"inspectionModes"`
	Connections     []struct{} `json:"connections"`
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

// A retry cannot carry a limit, credentials, or approval.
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

func discovery(providers registry) Result {
	data := &catalog{}
	for _, name := range providers.names() {
		data.Providers = append(data.Providers, entry{
			Provider: name, DisplayName: providers.byName[name].displayName, Category: "deployment", Resources: []string{"connection"},
			InspectionModes: []mode{{
				Mode: "connection", Resource: "connection", Default: true,
				Required: []string{"provider"}, Optional: []string{"resource", "scope"},
			}},
			Connections: []struct{}{},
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
		Error: &failure{"VALIDATION", "Connection inspection does not accept a limit.", details{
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
	if r.Error != nil {
		lines := []string{r.Error.Message, r.AgentInstruction.Message}
		if call := r.Error.Details.SuggestedCall; call != nil {
			raw, err := json.Marshal(call)
			if err != nil {
				return "", fmt.Errorf("format suggested call: %w", err)
			}
			lines = append(lines, string(raw))
		}
		if setup := r.Error.Details.ConnectionSetup; setup != nil {
			target := setup.DisplayName
			if setup.Scope != "" {
				target += " · " + string(setup.Scope)
			}
			lines = append(lines, target+" · "+setup.SetupMethod)
		}
		return strings.Join(lines, "\n"), nil
	}
	var lines []string
	for _, p := range r.Data.Providers {
		lines = append(lines, string(p.Provider)+" · "+p.DisplayName+" · no saved connection")
	}
	return strings.Join(lines, "\n"), nil
}
