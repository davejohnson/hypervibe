package serviceplan_test

import (
	"bytes"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/davejohnson/hypervibe/go/internal/planner/serviceplan"
)

func recordedPlan(t *testing.T) []byte {
	t.Helper()
	raw, err := os.ReadFile("../../../../src/adapters/engine/opentofu/__tests__/fixtures/cloud-run-plan.json")
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestRecordedDecisions(t *testing.T) {
	p, err := serviceplan.Preview(recordedPlan(t))
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Actions) != 7 || len(p.Blockers) != 0 || len(p.UnmanagedDeletes) != 0 ||
		!slices.Equal(p.Confirmations(), []string{"service:invoker", "service:maximum", "service:minimum", "service:reset"}) {
		t.Fatalf("unexpected service plan: %+v", p)
	}
	for _, a := range p.Actions {
		switch a.Service {
		case "default", "capped":
			if a.Type != "noop" || len(a.Operations) != 0 || a.Billable {
				t.Fatal("unchanged service proposed a write")
			}
		case "maximum", "minimum", "reset":
			if a.Type != "update" || !a.RequiresConfirm || !a.Billable {
				t.Fatalf("scaling approval lost for %s", a.Service)
			}
		case "port":
			if a.Type != "update" || a.Billable || a.RequiresConfirm {
				t.Fatal("port-only change was treated as a resize")
			}
		case "invoker":
			grant := serviceplan.Operation{Address: "google_cloud_run_v2_service_iam_member.invoker_public", Operation: "create"}
			if !slices.Equal(a.Operations, []serviceplan.Operation{grant}) || !a.RequiresConfirm ||
				!slices.Contains(a.Access, serviceplan.Access{Field: grant.Address + ".member", From: "resource absent", To: "anyone on the internet"}) {
				t.Fatal("public grant was hidden or included an unrelated service write")
			}
		default:
			t.Fatalf("unexpected service %s", a.Service)
		}
	}
}

func TestRejectIncompleteRecordings(t *testing.T) {
	recorded := recordedPlan(t)
	for _, tc := range []struct{ name, before, after string }{
		{"unknown operation", `"action": "noop"`, `"action": "forget"`},
		{"missing operation", `"action": "noop",`, ""},
		{"foreign mapping", `"actionId": "service:capped"`, `"actionId": "service:default"`},
		{"duplicate address", `"address": "google_cloud_run_v2_service.default"`, `"address": "google_cloud_run_v2_service.capped"`},
		{"mismatched address", `"address": "google_cloud_run_v2_service.capped"`, `"address": "google_cloud_run_v2_service_iam_member.capped"`},
		{"missing cost policy", `"costAttributes":`, `"oldCostAttributes":`},
		{"missing path", `"changedAttributePaths": []`, `"changedAttributePaths": null`},
		{"contradictory attributes", `"changedAttributes": []`, `"changedAttributes": ["template"]`},
		{"private field", `"action": "noop"`, `"action": "noop", "after": "private-marker"`},
		{"duplicate field", `"action": "noop"`, `"action": "create", "action": "noop"`},
		{"missing access approval", `"accessNeedsApproval": true,`, ""},
		{"unknown access label", `"anyone on the internet"`, `"private-marker"`},
		{"unreviewed public update", `"accessNeedsApproval": true,`, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := bytes.Replace(recorded, []byte(tc.before), []byte(tc.after), 1)
			if tc.name == "unreviewed public update" {
				raw = bytes.Replace(raw, []byte(`"action": "create"`), []byte(`"action": "update"`), 1)
			}
			if bytes.Equal(raw, recorded) {
				t.Fatal("recording no longer contains the intended field")
			}
			p, err := serviceplan.Preview(raw)
			if err == nil || len(p.Actions) != 0 || strings.Contains(err.Error(), "private-marker") {
				t.Fatal("invalid observation was accepted or reflected")
			}
		})
	}
	if _, err := serviceplan.Preview(append(recorded, '{', '}')); err == nil {
		t.Fatal("accepted a trailing document")
	}
}

func TestRejectInvalidInspectionPaths(t *testing.T) {
	const address = "google_cloud_run_v2_service.web"
	resources := map[string]serviceplan.Resource{
		address: {Kind: "service", ID: "service:web", Name: "web", Billable: true, CostAttributes: []string{"template.*.scaling"}},
	}
	for _, step := range []serviceplan.Step{{}, {Name: "bad", Index: true}, {Name: "4294967296", Index: true}} {
		inspection := serviceplan.Inspection{Unsupported: []string{}, Changes: []serviceplan.Change{{
			Address: address, Type: "google_cloud_run_v2_service", Action: "update", Sensitive: new(false),
			Attributes: []string{"template"}, Paths: [][]serviceplan.Step{{{Name: "template"}, step}},
		}}}
		if p, err := inspection.Preview(resources); err == nil || len(p.Actions) != 0 {
			t.Errorf("accepted invalid path step %+v", step)
		}
	}
}
