package state

import (
	"context"
	"database/sql"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"strings"
	"time"
)

// The TypeScript repository preserves interrupted applies as failed runs
// with this exact marker. Compare it in SQLite so no raw error is returned.
const interruptedApply = "The process that started this apply stopped before it finished, so its outcome is unknown. Check the environment with hv_status, then plan again."

const (
	maxReceiptBytes = 1 << 20
	maxReceipts     = 4096
)

type Run struct {
	ID          string    `json:"id"`
	Project     string    `json:"project"`
	Environment string    `json:"environment"`
	Type        string    `json:"type"`
	Status      string    `json:"status"`
	StartedAt   *string   `json:"startedAt"`
	CompletedAt *string   `json:"completedAt"`
	Interrupted bool      `json:"interrupted"`
	Receipts    []Receipt `json:"receipts"`
}

// Step numbers are local to this attempt. Stored action names can include
// sensitive values or instructions, so only expose their order and identity.
type Receipt struct {
	StepNumber int    `json:"stepNumber"`
	Status     string `json:"status"`
	Timestamp  string `json:"timestamp"`
}

// Track each step separately. A repeated checkpoint replaces the outstanding
// one, and a late success cannot erase a failure in the same attempt.
type receiptState uint8

const (
	settled receiptState = iota
	awaiting
	rejected
)

func (s receiptState) next(status string) (receiptState, error) {
	switch status {
	case "pending":
		if s == settled {
			return awaiting, nil
		}
	case "success":
		if s == awaiting {
			return settled, nil
		}
	case "failure", "blocked":
		return rejected, nil
	case "skipped":
	default:
		return rejected, errors.New("unknown receipt status")
	}
	return s, nil
}

func (r *Reader) Run(ctx context.Context, project, env, id string) (*Run, error) {
	if !r.label(project) || !r.label(env) {
		return nil, nil
	}
	var result *Run
	err := r.withSnapshot(ctx, func(db *sql.DB) error {
		// Separate foreign keys on runs do not prove that the selected
		// environment belongs to the run's project. Require both relationships.
		// A string scan also accepts a SQLite BLOB. Reject malformed storage
		// before a byte sequence can be mistaken for a successful status.
		row := db.QueryRowContext(ctx, `
			SELECT r.type,
			       CASE WHEN typeof(r.status) = 'text' AND typeof(r.error) IN ('null','text')
			             AND typeof(r.started_at) IN ('null','text') AND typeof(r.completed_at) IN ('null','text')
			            THEN r.status END,
			       r.started_at, r.completed_at, r.error IS NOT NULL, r.error IS ?,
			       CASE WHEN typeof(r.receipts) = 'text' AND length(CAST(r.receipts AS BLOB)) <= ?
			            THEN r.receipts END
			FROM projects p
			JOIN environments e ON e.project_id = p.id
			JOIN runs r ON r.environment_id = e.id AND r.project_id = p.id
			WHERE p.name = ? AND e.name = ? AND r.id = ? AND r.type IN ('apply', 'deploy')
			  AND typeof(p.id) = 'text' AND typeof(e.id) = 'text' AND p.id <> '' AND e.id <> ''`,
			interruptedApply, maxReceiptBytes, project, env, id)
		run := Run{ID: id, Project: project, Environment: env}
		var hasError, marker bool
		var raw []byte
		err := row.Scan(&run.Type, &run.Status, &run.StartedAt, &run.CompletedAt, &hasError, &marker, &raw)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		run.Interrupted = marker && run.Type == "apply" && run.Status == "failed"
		if err := run.readEvidence(raw, hasError); err != nil {
			return err
		}
		result = &run
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func recordedTime(value string) (time.Time, error) {
	if !strings.HasSuffix(value, "Z") || len(value) > len("2006-01-02T15:04:05.000000000Z") {
		return time.Time{}, errors.New("invalid run timestamp")
	}
	return time.Parse(time.RFC3339Nano, value)
}

func (run *Run) readEvidence(raw []byte, hasError bool) error {
	var started, completed time.Time
	if run.StartedAt != nil {
		var err error
		started, err = recordedTime(*run.StartedAt)
		if err != nil {
			return err
		}
	}
	if run.CompletedAt != nil {
		var err error
		completed, err = recordedTime(*run.CompletedAt)
		if err != nil || completed.Before(started) {
			return errors.New("invalid completion time")
		}
	}
	switch run.Status {
	case "pending":
		// Pending with a completion time is an ended attempt with an unknown outcome.
	case "running":
		if run.StartedAt == nil || run.CompletedAt != nil {
			return errors.New("inconsistent running attempt")
		}
	case "failed", "blocked", "cancelled", "succeeded":
		if run.CompletedAt == nil || run.Status == "succeeded" && (hasError || run.StartedAt == nil) {
			return errors.New("inconsistent completed attempt")
		}
	default:
		return errors.New("unknown run status")
	}

	var records []struct {
		Step      string         `json:"step"`
		Status    string         `json:"status"`
		Timestamp string         `json:"timestamp"`
		Result    jsontext.Value `json:"result"`
		Error     jsontext.Value `json:"error"`
	}
	if err := json.Unmarshal(raw, &records, json.RejectUnknownMembers(true)); err != nil || records == nil || len(records) > maxReceipts {
		return errors.New("invalid or excessive run receipts")
	}
	run.Receipts = make([]Receipt, 0, len(records))
	steps := make(map[string]struct {
		number int
		state  receiptState
	})
	releases := make(map[string]releaseCheckpoint)
	for _, record := range records {
		at, err := recordedTime(record.Timestamp)
		if err != nil || strings.TrimSpace(record.Step) == "" {
			return errors.New("invalid receipt identity or timestamp")
		}
		if run.Status == "succeeded" && (at.Before(started) || at.After(completed)) {
			return errors.New("receipt outside completed attempt")
		}
		step := steps[record.Step]
		if step.number == 0 {
			step.number = len(steps) + 1
		}
		if record.Status == "success" && len(record.Error) > 0 && record.Error.Kind() != 'n' {
			return errors.New("successful receipt contains an error")
		}
		step.state, err = step.state.next(record.Status)
		if err != nil {
			return err
		}
		steps[record.Step] = step
		if run.Status == "succeeded" {
			if err := checkEngineOutcomes(record.Result); err != nil {
				return err
			}
			if strings.HasPrefix(record.Step, "native-release:") {
				if err := checkRelease(releases, record.Step, record.Status, record.Result); err != nil {
					return err
				}
			}
		}
		run.Receipts = append(run.Receipts, Receipt{step.number, record.Status, record.Timestamp})
	}
	if run.Status == "succeeded" {
		for _, step := range steps {
			if step.state != settled {
				return errors.New("unresolved or unsuccessful receipt in completed run")
			}
		}
	}
	return nil
}

// A segment succeeds only if every recorded resource change succeeded.
// Neither diagnostics nor resource addresses belong in the summary.
func checkEngineOutcomes(raw jsontext.Value) error {
	if len(raw) == 0 {
		return nil
	}
	var result struct {
		Segment  string            `json:"engineSegment"`
		Outcomes map[string]string `json:"outcomes"`
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return errors.New("invalid receipt result")
	}
	if result.Segment == "" && result.Outcomes == nil {
		return nil
	}
	if strings.TrimSpace(result.Segment) == "" || len(result.Outcomes) == 0 {
		return errors.New("incomplete engine receipt")
	}
	for address, outcome := range result.Outcomes {
		if strings.TrimSpace(address) == "" || outcome != "succeeded" {
			return errors.New("unconfirmed engine outcome")
		}
	}
	return nil
}

// The native release writer checkpoints intent first, then the acknowledged
// deployment ID. Never let a different target resolve an earlier submission.
type releaseCheckpoint struct {
	Project     string `json:"projectId"`
	Environment string `json:"environmentId"`
	Service     string `json:"serviceId"`
	Repo        string `json:"repo"`
	Branch      string `json:"branch"`
	Commit      string `json:"commitSha"`
	Fingerprint string `json:"releaseFingerprint"`
	Deployment  string `json:"deploymentId"`
}

func checkRelease(seen map[string]releaseCheckpoint, step, status string, raw jsontext.Value) error {
	var current releaseCheckpoint
	if err := json.Unmarshal(raw, &current); err != nil || current.Project == "" || current.Environment == "" ||
		current.Service == "" || current.Repo == "" || current.Branch == "" || current.Fingerprint == "" ||
		len(current.Commit) != 40 || strings.Trim(current.Commit, "abcdef0123456789") != "" ||
		status == "success" && current.Deployment == "" {
		return errors.New("incomplete native release receipt")
	}
	if previous, exists := seen[step]; exists {
		if previous.Deployment == "" {
			previous.Deployment = current.Deployment
		}
		if previous != current {
			return errors.New("native release identity changed")
		}
	}
	seen[step] = current
	return nil
}
