package state

import (
	"fmt"
	"strings"
	"testing"
)

func TestCompletedRunEvidence(t *testing.T) {
	start, end := "2026-01-02T03:04:05Z", "2026-01-02T03:05:00.123Z"
	for _, tc := range []struct {
		name   string
		events string
		accept bool
	}{
		{"empty no-op", "", true},
		{"repeated checkpoint", "a.pending a.pending b.success a.success", true},
		{"sibling finished first", "a.pending b.success", false},
		{"late pending", "a.success a.pending", false},
		{"skipping cannot resolve pending", "a.pending a.skipped", false},
		{"later success cannot erase failure", "a.failure a.success", false},
		{"later success cannot erase block", "a.blocked b.success", false},
		{"unknown status", "a.done", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			run := Run{Status: "succeeded", StartedAt: &start, CompletedAt: &end}
			var receipts []string
			for _, event := range strings.Fields(tc.events) {
				step, status, _ := strings.Cut(event, ".")
				receipts = append(receipts, fmt.Sprintf(`{"step":"%s","status":"%s","timestamp":"%s"}`, step, status, start))
			}
			err := run.readEvidence([]byte("["+strings.Join(receipts, ",")+"]"), false, nil)
			if (err == nil) != tc.accept {
				t.Fatalf("accepted=%t, expected %t (%v)", err == nil, tc.accept, err)
			}
		})
	}
}

func TestInconsistentAttemptStops(t *testing.T) {
	start, end := "2026-01-02T03:04:05Z", "2026-01-02T03:05:00Z"
	for _, run := range []Run{
		{Status: "complete"},
		{Status: "running"},
		{Status: "running", StartedAt: &start, CompletedAt: &end},
		{Status: "failed", StartedAt: &start},
		{Status: "succeeded", CompletedAt: &end},
		{Status: "succeeded", StartedAt: &start},
		{Status: "succeeded", StartedAt: &end, CompletedAt: &start},
	} {
		if run.readEvidence([]byte("[]"), false, nil) == nil {
			t.Errorf("accepted inconsistent %s attempt", run.Status)
		}
	}
	run := Run{Status: "succeeded", StartedAt: &start, CompletedAt: &end}
	if run.readEvidence([]byte("[]"), true, nil) == nil {
		t.Fatal("succeeded despite a saved run error")
	}
	for _, invalid := range []string{
		`null`, `[null]`, `[{}]`, `[{"status":"success","timestamp":"2026-01-02T03:04:05Z"}]`,
		`[{"step":"step","status":"success","timestamp":"bad"}]`,
		`[{"step":"step","status":"failure","status":"success","timestamp":"2026-01-02T03:04:05Z"}]`,
		`[{"step":"step","status":"success","error":"failed","timestamp":"2026-01-02T03:04:05Z"}]`,
	} {
		if run.readEvidence([]byte(invalid), false, nil) == nil {
			t.Errorf("accepted invalid receipts %s", invalid)
		}
	}
}
