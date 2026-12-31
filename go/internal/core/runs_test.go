package core

import (
	"context"
	"strings"
	"testing"

	"github.com/davejohnson/hypervibe/go/internal/state"
)

func TestCancelledProgress(t *testing.T) {
	cmd, err := runs(state.NewReader())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	r := cmd.Execute(ctx, []byte(`{"action":"progress","project":"store","env":"prod","runId":"aaaaaaaa-bbbb-4ccc-8ddd-000000000001","waitSeconds":25}`))
	if r.Error == nil || r.Error.Code != "INTERNAL" || !strings.Contains(r.Error.Message, "cancelled") ||
		r.Data != nil || r.AgentInstruction.Action != "stop_and_report" {
		t.Fatalf("cancelled progress returned %+v", r.Error)
	}
}
