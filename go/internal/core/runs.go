package core

import (
	"context"
	"fmt"
	"regexp"
	"strings"

	"github.com/davejohnson/hypervibe/go/internal/state"
)

type runInput struct {
	Action  selector `json:"action" jsonschema:"Use get for the full receipt history or progress for one snapshot."`
	Project selector `json:"project" jsonschema:"Exact local project name."`
	Env     selector `json:"env" jsonschema:"Stable environment key, even after a rename."`
	RunID   selector `json:"runId" jsonschema:"Exact UUID of the apply or deploy attempt."`
}

type runData struct {
	Run *state.Run `json:"run"`
}

type runProgress struct {
	RunID        string         `json:"runId"`
	Project      string         `json:"project"`
	Environment  string         `json:"environment"`
	Type         string         `json:"type"`
	Status       string         `json:"status"`
	Interrupted  bool           `json:"interrupted"`
	StartedAt    *string        `json:"startedAt"`
	CompletedAt  *string        `json:"completedAt"`
	ReceiptCount int            `json:"receiptCount"`
	LastStep     *state.Receipt `json:"lastStep,omitempty"`
}

func runs(reader *state.Reader) (ReadCommand, error) {
	id := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	cmd, err := readCommand("runs", "Read one local apply or deploy by project, env and runId. Use get for history or progress for the latest recorded step. No waiting or cloud checks.",
		func(ctx context.Context, input runInput) Result {
			if (input.Action != "get" && input.Action != "progress") || input.Project == "" || input.Env == "" || !id.MatchString(string(input.RunID)) {
				return stop("VALIDATION", "Use get or progress with the exact project, environment key and run ID.", details{})
			}
			run, err := reader.Run(ctx, string(input.Project), string(input.Env), string(input.RunID))
			if err != nil {
				return stop("UNSUPPORTED", "Cannot safely read this local run. Its outcome is unknown. Do not retry the operation.", details{})
			}
			if run == nil {
				return stop("NOT_FOUND", "No local apply or deploy matches that ID and scope. The outcome is unknown.", details{})
			}
			result := Result{OK: true, Data: runData{run}}
			if input.Action == "progress" {
				result.Data = progress(run)
			}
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
	return cmd, nil
}

func guidance(run *state.Run) string {
	switch {
	case run.Interrupted:
		return "This apply was interrupted. The cloud outcome is unknown. Do not retry automatically."
	case run.Status == "running" || run.Status == "pending" && run.CompletedAt == nil:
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
	return text
}

func (data runData) text() string {
	lines := []string{progress(data.Run).header()}
	for _, receipt := range data.Run.Receipts {
		lines = append(lines, receiptText(receipt))
	}
	return strings.Join(lines, "\n")
}
