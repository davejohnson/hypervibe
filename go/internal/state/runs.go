package state

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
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

const NoApply = "no_apply_recorded"

type RunQuery struct {
	Project, Environment, RunID, PlanID string
	Wait                                time.Duration
	AfterReceipt                        *int

	projectID, environmentID string
}

func (run *Run) Active() bool {
	return run.Status == "running" || run.Status == "pending" && run.CompletedAt == nil
}

// A wait starts looking for an apply or watching one exact attempt. Finding
// the first apply, a change, or a terminal result ends the wait.
func (r *Reader) Run(ctx context.Context, q RunQuery) (*Run, error) {
	if !r.label(q.Project) || !r.label(q.Environment) || (q.RunID == "") == (q.PlanID == "") {
		return nil, nil
	}
	deadline := time.Now().Add(q.Wait)
	var previous *Run
	for {
		var run *Run
		err := r.withSnapshot(ctx, func(db *sql.DB) error {
			var err error
			run, err = q.read(ctx, db)
			if errors.Is(err, sql.ErrNoRows) {
				return nil
			}
			return err
		})
		if err != nil || run == nil {
			return nil, err
		}
		remaining := time.Until(deadline)
		if remaining <= 0 || !run.Active() && run.Status != NoApply {
			return run, nil
		}
		if previous == nil {
			if q.AfterReceipt != nil && *q.AfterReceipt != len(run.Receipts) {
				return run, nil
			}
			// Pin this ID even if another attempt starts before the next snapshot.
			q.RunID = run.ID
		} else if run.Status != previous.Status || len(run.Receipts) != len(previous.Receipts) {
			return run, nil
		}
		previous = run
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(min(time.Second, remaining)):
		}
	}
}

func (q *RunQuery) read(ctx context.Context, db *sql.DB) (*Run, error) {
	// Separate foreign keys on runs do not prove that the selected
	// environment belongs to the run's project. Require both relationships.
	var projectID, environmentID, kind string
	err := db.QueryRowContext(ctx, `
		SELECT p.id, e.id, CASE WHEN typeof(r.type) = 'text' THEN r.type END
		FROM projects p
		JOIN environments e ON e.project_id = p.id
		JOIN runs r ON r.environment_id = e.id AND r.project_id = p.id
		WHERE p.name = ? AND e.name = ? AND r.id = ?
		  AND typeof(p.id) = 'text' AND typeof(e.id) = 'text' AND p.id <> '' AND e.id <> ''`,
		q.Project, q.Environment, cmp.Or(q.PlanID, q.RunID)).Scan(&projectID, &environmentID, &kind)
	if err != nil {
		return nil, err
	}
	if q.projectID != "" && (projectID != q.projectID || environmentID != q.environmentID) {
		return nil, nil
	}
	q.projectID, q.environmentID = projectID, environmentID
	run := Run{ID: q.RunID, Project: q.Project, Environment: q.Environment}
	if q.PlanID != "" {
		if kind != "plan" {
			return nil, nil
		}
		// Match either occurrence of a duplicate link, then refuse the
		// ambiguous record. Never fall back to an older success.
		err = db.QueryRowContext(ctx, `
			SELECT CASE WHEN typeof(id) = 'text' AND typeof(plan) = 'text'
			             AND (SELECT count(*) FROM json_each(plan) WHERE key = 'planRunId') = 1
			            THEN id END
			FROM runs
			WHERE project_id = ? AND environment_id = ? AND type = 'apply'
			  AND (? = '' OR id = ?)
			  AND EXISTS (SELECT 1 FROM json_each(plan) WHERE key = 'planRunId' AND value = ?)
			ORDER BY rowid DESC LIMIT 1`, projectID, environmentID, q.RunID, q.RunID, q.PlanID).Scan(&run.ID)
		if errors.Is(err, sql.ErrNoRows) && q.RunID == "" {
			run.Status = NoApply
			return &run, nil
		}
		if err != nil {
			return nil, err
		}
		id, err := uuid.Parse(run.ID)
		if err != nil || id.String() != run.ID || id.Version() != 4 || id.Variant() != uuid.RFC4122 {
			return nil, errors.New("invalid apply identity")
		}
	}

	// A string scan also accepts a SQLite BLOB. Reject malformed storage
	// before a byte sequence can be mistaken for a successful status.
	row := db.QueryRowContext(ctx, `
		SELECT type,
		       CASE WHEN typeof(status) = 'text' AND typeof(error) IN ('null','text')
		             AND typeof(started_at) IN ('null','text') AND typeof(completed_at) IN ('null','text')
		            THEN status END,
		       started_at, completed_at, error IS NOT NULL, error IS ?,
		       CASE WHEN typeof(receipts) = 'text' AND length(CAST(receipts AS BLOB)) <= ?
		            THEN receipts END
		FROM runs WHERE project_id = ? AND environment_id = ? AND id = ? AND type IN ('apply', 'deploy')`,
		interruptedApply, maxReceiptBytes, projectID, environmentID, run.ID)
	var hasError, marker bool
	var raw []byte
	if err := row.Scan(&run.Type, &run.Status, &run.StartedAt, &run.CompletedAt, &hasError, &marker, &raw); err != nil {
		return nil, err
	}
	run.Interrupted = marker && run.Type == "apply" && run.Status == "failed"
	var expected map[string]*engineSegment
	if run.Type == "apply" && run.Status == "succeeded" {
		expected, err = run.expectedSegments(ctx, db, projectID, environmentID)
		if err != nil {
			return nil, err
		}
	}
	if err := run.readEvidence(raw, hasError, expected); err != nil {
		return nil, err
	}
	return &run, nil
}

func recordedTime(value string) (time.Time, error) {
	if !strings.HasSuffix(value, "Z") || len(value) > len("2006-01-02T15:04:05.000000000Z") {
		return time.Time{}, errors.New("invalid run timestamp")
	}
	return time.Parse(time.RFC3339Nano, value)
}

func (run *Run) readEvidence(raw []byte, hasError bool, expected map[string]*engineSegment) error {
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
			if err := checkEngineOutcomes(expected, record.Step, record.Status, record.Result); err != nil {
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
		for _, remaining := range expected {
			if remaining != nil {
				return errors.New("missing engine receipt")
			}
		}
		for _, step := range steps {
			if step.state != settled {
				return errors.New("unresolved or unsuccessful receipt in completed run")
			}
		}
	}
	return nil
}

type engineSegment struct {
	ID        string   `json:"id"`
	Addresses []string `json:"addresses"`
}

// Several actions can share a segment. Each owns only its own addresses.
func (run *Run) expectedSegments(ctx context.Context, db *sql.DB, projectID, environmentID string) (map[string]*engineSegment, error) {
	var raw string
	err := db.QueryRowContext(ctx, `
		SELECT CASE WHEN typeof(a.plan) <> 'text' OR json_type(a.plan) <> 'object' THEN NULL
		            WHEN json_type(a.plan, '$.planRunId') IS NULL THEN '{}'
		            WHEN json_type(a.plan, '$.planRunId') = 'text'
		             AND typeof(p.plan) = 'text' AND json_type(p.plan) = 'object'
		             AND coalesce(json_type(p.plan, '$.actions'), 'array') = 'array'
		             AND (SELECT count(*) FROM json_each(a.plan) WHERE key = 'planRunId') = 1
		            THEN p.plan END
		FROM runs a LEFT JOIN runs p ON p.id = json_extract(a.plan, '$.planRunId')
		  AND p.project_id = a.project_id AND p.environment_id = a.environment_id
		  -- Migration 17 cancelled imported plans but kept their completed applies.
		  AND p.type = 'plan' AND p.status IN ('succeeded','cancelled')
		WHERE a.id = ? AND a.project_id = ? AND a.environment_id = ?`,
		run.ID, projectID, environmentID).Scan(&raw)
	if err != nil {
		return nil, err
	}
	var plan struct {
		Actions []struct {
			ID       string         `json:"id"`
			Metadata jsontext.Value `json:"metadata"`
		} `json:"actions"`
	}
	if err := json.Unmarshal([]byte(raw), &plan); err != nil {
		return nil, errors.New("invalid saved plan")
	}
	expected := make(map[string]*engineSegment)
	for _, a := range plan.Actions {
		if strings.TrimSpace(a.ID) == "" {
			return nil, errors.New("invalid saved action ID")
		}
		if len(a.Metadata) == 0 {
			continue
		}
		var metadata struct {
			Segment jsontext.Value `json:"engineSegment"`
		}
		if a.Metadata.Kind() != '{' || json.Unmarshal(a.Metadata, &metadata) != nil {
			return nil, errors.New("invalid action metadata")
		}
		if len(metadata.Segment) == 0 {
			continue
		}
		var s engineSegment
		if expected[a.ID] != nil || json.Unmarshal(metadata.Segment, &s) != nil || strings.TrimSpace(s.ID) == "" {
			return nil, errors.New("invalid engine action")
		}
		expected[a.ID] = &s
	}
	return expected, nil
}

func (s engineSegment) complete(outcomes map[string]string) bool {
	if len(s.Addresses) == 0 || len(s.Addresses) != len(outcomes) {
		return false
	}
	for _, address := range s.Addresses {
		if strings.TrimSpace(address) == "" || outcomes[address] != "succeeded" {
			return false
		}
		delete(outcomes, address)
	}
	return true
}

func checkEngineOutcomes(expected map[string]*engineSegment, step, status string, raw jsontext.Value) error {
	var result struct {
		Segment  jsontext.Value `json:"engineSegment"`
		Outcomes jsontext.Value `json:"outcomes"`
	}
	if len(raw) > 0 && json.Unmarshal(raw, &result) != nil {
		return errors.New("invalid receipt result")
	}
	segment, planned := expected[step]
	if !planned && len(result.Segment) == 0 && len(result.Outcomes) == 0 {
		return nil
	}
	var id string
	var outcomes map[string]string
	if segment == nil || status != "success" || json.Unmarshal(result.Segment, &id) != nil || id != segment.ID ||
		json.Unmarshal(result.Outcomes, &outcomes) != nil || !segment.complete(outcomes) {
		return errors.New("incomplete engine receipt")
	}
	// Keep the key so even a bare duplicate cannot pass as a non-engine step.
	expected[step] = nil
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
