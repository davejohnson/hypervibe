//go:build lean

package state

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"testing"
	"time"
)

// Check the proof and every Go transition in the same Lean invocation.
func TestReceiptTransitionsMatchLean(t *testing.T) {
	model, err := os.ReadFile("receipts.lean")
	if err != nil {
		t.Fatal(err)
	}
	source := bytes.NewBuffer(model)
	names := [...]string{settled: "settled", awaiting: "awaiting", rejected: "rejected"}
	for from, name := range names {
		for _, event := range []string{"pending", "success", "failure", "blocked", "skipped"} {
			to, err := receiptState(from).next(event)
			if err != nil {
				t.Fatal(err)
			}
			fmt.Fprintf(source, "\nexample : advance .%s .%s = .%s := rfl\n", name, event, names[to])
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "lean", "--stdin", "-DwarningAsError=true")
	cmd.Stdin = source
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("receipt model: %v\n%s", err, out)
	}
}
