package state

import (
	"strings"
	"testing"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

func TestApplyNoAuthorityFromZeroValues(t *testing.T) {
	ctx := t.Context()
	var claim ApplyClaim
	if step, err := claim.begin(ctx, nil); err == nil || step.action.ID != "" {
		t.Fatal("missing claim authorized work")
	}
	if err := claim.Abort(ctx); err == nil {
		t.Fatal("missing claim accepted a stop")
	}
	if next, err := (applyStep{}).finish(ctx, applySucceeded, nil); err == nil || next != nil {
		t.Fatal("missing step accepted a result")
	}
	invented := ApplyConflict{Reason: "plan_in_progress", RunID: "guessed"}
	if err := invented.MarkInterrupted(ctx); err == nil {
		t.Fatal("a run ID alone authorized recovery")
	}
}

func TestApplyReceiptCapacity(t *testing.T) {
	changes := make([]planner.ComponentDecision, maxReceipts/2+1)
	for i := range changes {
		changes[i].ID = "volume:web"
	}
	if err := checkReceiptCapacity(changes[:maxReceipts/2]); err != nil {
		t.Fatal(err)
	}
	if checkReceiptCapacity(changes) == nil {
		t.Fatal("too many receipts")
	}
	// The identifier fits on its own. Its escaped JSON in two receipts does not.
	changes[0].ID = strings.Repeat("\\", maxReceiptBytes/4)
	if checkReceiptCapacity(changes[:1]) == nil {
		t.Fatal("receipts exceed the reader byte limit")
	}
}
