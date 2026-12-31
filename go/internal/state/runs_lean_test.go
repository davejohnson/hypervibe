//go:build lean

package state

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// Check the proofs and the Go decisions in the same Lean invocation.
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
	// Two planned addresses and one possible substitution, each absent,
	// successful or unresolved. Report them in reverse order.
	for _, addresses := range [][]string{{}, {"0"}, {"0", "1"}, {"0", "0"}} {
		for mask := range 27 {
			outcomes := make(map[string]string)
			var results []string
			for _, address := range []string{"2", "1", "0"} {
				status := [...]string{"", "succeeded", "unknown"}[mask%3]
				mask /= 3
				if status != "" {
					outcomes[address] = status
					results = append(results, fmt.Sprintf("(%s, %t)", address, status == "succeeded"))
				}
			}
			accepted := engineSegment{Addresses: addresses}.complete(outcomes)
			fmt.Fprintf(source, "example : complete [%s] [%s] = %t := rfl\n",
				strings.Join(addresses, ","), strings.Join(results, ","), accepted)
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
