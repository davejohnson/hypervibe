package core

import (
	"context"
	"fmt"
	"regexp"
	"strings"

	"github.com/davejohnson/hypervibe/go/internal/state"
)

type runInput struct {
	Action  selector `json:"action" jsonschema:"Only get is supported."`
	Project selector `json:"project" jsonschema:"Exact local project name."`
	Env     selector `json:"env" jsonschema:"Stable environment key, even after a rename."`
	RunID   selector `json:"runId" jsonschema:"Exact UUID of the apply or deploy attempt."`
}

type runData struct {
	Run *state.Run `json:"run"`
}

func runs(reader *state.Reader) (ReadCommand, error) {
	id := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	cmd, err := readCommand("runs", "Read a single local apply or deploy receipt history with action get, project, env and runId. No cloud checks or changes.",
		func(ctx context.Context, input runInput) Result {
			if input.Action != "get" || input.Project == "" || input.Env == "" || !id.MatchString(string(input.RunID)) {
				return stop("VALIDATION", "Use action get with the exact project, environment key and run ID.", details{})
			}
			run, err := reader.Run(ctx, string(input.Project), string(input.Env), string(input.RunID))
			if err != nil {
				return stop("UNSUPPORTED", "Cannot safely read this local run. Its outcome is unknown. Do not retry the operation.", details{})
			}
			if run == nil {
				return stop("NOT_FOUND", "No local apply or deploy matches that ID and scope. The outcome is unknown.", details{})
			}
			result := Result{OK: true, Data: runData{run}}
			if run.Status != "succeeded" {
				result.AgentInstruction = &instruction{"stop_and_report", guidance(run)}
			}
			return result
		})
	if err != nil {
		return ReadCommand{}, err
	}
	cmd.Schema.Properties["action"].Enum = []any{"get"}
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

func (data runData) text() string {
	run := data.Run
	lines := []string{
		run.Project + " · " + run.Environment + " · " + run.Type + " · " + run.ID,
		"Saved run status " + run.Status + " · live outcome unverified",
	}
	for _, receipt := range run.Receipts {
		lines = append(lines, fmt.Sprintf("Step %d · %s · %s", receipt.StepNumber, receipt.Status, receipt.Timestamp))
	}
	return strings.Join(lines, "\n")
}
