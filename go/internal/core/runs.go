package core

import (
	"cmp"
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/davejohnson/hypervibe/go/internal/state"
	"github.com/google/jsonschema-go/jsonschema"
)

// Omission and zero have different meanings. Explicit null is never a count.
type count struct{ value *int }

func (c *count) UnmarshalJSON(raw []byte) error {
	if err := json.Unmarshal(raw, &c.value); err != nil || c.value == nil || *c.value < 0 {
		return errors.New("expected a nonnegative integer")
	}
	return nil
}

func (c count) MarshalJSON() ([]byte, error) { return json.Marshal(c.value) }

type runInput struct {
	Action       selector `json:"action" jsonschema:"Use get for the full receipt history or progress to follow one attempt."`
	Project      selector `json:"project" jsonschema:"Exact local project name."`
	Env          selector `json:"env" jsonschema:"Stable environment key, even after a rename."`
	RunID        selector `json:"runId,omitempty" jsonschema:"Exact UUID of the apply or deploy attempt."`
	PlanID       selector `json:"planId,omitempty" jsonschema:"Progress only. Find the latest apply of this plan until you have its run ID."`
	WaitSeconds  count    `json:"waitSeconds,omitempty"`
	AfterReceipt count    `json:"afterReceipt,omitempty"`
}

type runData struct {
	Run *state.Run `json:"run"`
}

type noApply struct {
	Project     string `json:"project"`
	Environment string `json:"environment"`
	Status      string `json:"status"`
}

func (n noApply) text() string {
	return n.Project + " · " + n.Environment + " · No local apply recorded for this plan."
}

type followRun struct {
	Command string   `json:"command"`
	Input   runInput `json:"input"`
}

type runProgress struct {
	RunID         string         `json:"runId"`
	Project       string         `json:"project"`
	Environment   string         `json:"environment"`
	Type          string         `json:"type"`
	Status        string         `json:"status"`
	Interrupted   bool           `json:"interrupted"`
	StartedAt     *string        `json:"startedAt"`
	CompletedAt   *string        `json:"completedAt"`
	ReceiptCount  int            `json:"receiptCount"`
	LastStep      *state.Receipt `json:"lastStep,omitempty"`
	SuggestedCall *followRun     `json:"suggestedCall,omitempty"`
}

const maxWaitSeconds = 45

func (in runInput) valid(id *regexp.Regexp) bool {
	if in.Project == "" || in.Env == "" || (in.RunID == "") == (in.PlanID == "") ||
		!id.MatchString(string(cmp.Or(in.RunID, in.PlanID))) {
		return false
	}
	wait, after := in.WaitSeconds.value, in.AfterReceipt.value
	switch in.Action {
	case "get":
		return in.RunID != "" && wait == nil && after == nil
	case "progress":
		return (wait == nil || *wait <= maxWaitSeconds) && (after == nil || in.RunID != "")
	default:
		return false
	}
}

func runs(reader *state.Reader) (ReadCommand, error) {
	id := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	cmd, err := readCommand("runs", "Read a local apply or deploy by project and env. Use get with runId for history or progress with runId or planId to wait for changes. No cloud checks.",
		func(ctx context.Context, input runInput) Result {
			if !input.valid(id) {
				return stop("VALIDATION", "Supply project and env. Use get with runId or progress with one runId or planId. Only progress accepts waitSeconds (0 to 45) and afterReceipt (runId only).", details{})
			}
			query := state.RunQuery{Project: string(input.Project), Environment: string(input.Env),
				RunID: string(input.RunID), PlanID: string(input.PlanID), AfterReceipt: input.AfterReceipt.value}
			if wait := input.WaitSeconds.value; wait != nil {
				query.Wait = time.Duration(*wait) * time.Second
			}
			run, err := reader.Run(ctx, query)
			if err != nil {
				if ctx.Err() != nil {
					return stop("INTERNAL", "The local read was cancelled. This does not stop the original operation.", details{})
				}
				return stop("UNSUPPORTED", "Cannot safely read this local run. Its outcome is unknown. Do not retry the operation.", details{})
			}
			if run == nil {
				return stop("NOT_FOUND", "No local run matches that ID and scope. The outcome is unknown.", details{})
			}
			if run.Status == state.NoApply {
				return Result{OK: true, Data: noApply{run.Project, run.Environment, run.Status},
					AgentInstruction: &instruction{"stop_and_report", "The outcome is unknown. The apply may have started elsewhere. Check the original command and do not retry automatically."}}
			}
			var data readData = runData{run}
			if input.Action == "progress" {
				p := progress(run)
				if run.Active() {
					p.SuggestedCall = &followRun{"hv_runs", runInput{
						Action: "progress", Project: input.Project, Env: input.Env, RunID: selector(run.ID),
						AfterReceipt: count{new(p.ReceiptCount)}, WaitSeconds: count{new(25)},
					}}
					return Result{OK: true, Data: p}
				}
				data = p
			}
			result := Result{OK: true, Data: data}
			if run.Status != "succeeded" {
				result.AgentInstruction = &instruction{"stop_and_report", guidance(run)}
			}
			return result
		})
	if err != nil {
		return ReadCommand{}, err
	}
	cmd.Schema.Properties["action"].Enum = []any{"get", "progress"}
	cmd.Schema.Properties["runId"].Pattern = id.String()
	cmd.Schema.Properties["planId"].Pattern = id.String()
	cmd.Schema.Properties["waitSeconds"] = &jsonschema.Schema{Type: "integer", Minimum: new(0.0), Maximum: new(float64(maxWaitSeconds)),
		Description: "Progress only. Seconds to wait for a change. Default 0."}
	cmd.Schema.Properties["afterReceipt"] = &jsonschema.Schema{Type: "integer", Minimum: new(0.0),
		Description: "Progress with runId only. Return immediately if the receipt count differs."}
	return cmd, nil
}

func guidance(run *state.Run) string {
	switch {
	case run.Interrupted:
		return "This apply was interrupted. The cloud outcome is unknown. Do not retry automatically."
	case run.Active():
		return "This attempt has no recorded completion. Check the original operation and do not restart it."
	case run.Status == "pending":
		return "This attempt ended with an unknown outcome. Do not retry automatically."
	default:
		return "This attempt ended with status " + run.Status + ". Check the original operation before any retry."
	}
}

func progress(r *state.Run) runProgress {
	p := runProgress{
		RunID: r.ID, Project: r.Project, Environment: r.Environment, Type: r.Type,
		Status: r.Status, Interrupted: r.Interrupted, StartedAt: r.StartedAt, CompletedAt: r.CompletedAt,
		ReceiptCount: len(r.Receipts),
	}
	if p.ReceiptCount > 0 {
		p.LastStep = &r.Receipts[p.ReceiptCount-1]
	}
	return p
}

func (p runProgress) header() string {
	return p.Project + " · " + p.Environment + " · " + p.Type + " · " + p.RunID +
		"\nSaved run status " + p.Status + " · live outcome unverified"
}

func receiptText(r state.Receipt) string {
	return fmt.Sprintf("Step %d · %s · %s", r.StepNumber, r.Status, r.Timestamp)
}

func (p runProgress) text() string {
	text := fmt.Sprintf("%s\nReceipt count · %d", p.header(), p.ReceiptCount)
	if p.LastStep != nil {
		text += "\n" + receiptText(*p.LastStep)
	}
	if p.SuggestedCall != nil {
		text += "\nThis attempt has no recorded completion. Wait for a change on this run and do not restart it."
	}
	return text
}

func (data runData) text() string {
	lines := []string{progress(data.Run).header()}
	for _, receipt := range data.Run.Receipts {
		lines = append(lines, receiptText(receipt))
	}
	return strings.Join(lines, "\n")
}
