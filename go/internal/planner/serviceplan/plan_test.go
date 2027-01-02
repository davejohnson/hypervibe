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
	p, err := serviceplan.Preview("gcp", recordedPlan(t))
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
			p, err := serviceplan.Preview("gcp", raw)
			if err == nil || len(p.Actions) != 0 || strings.Contains(err.Error(), "private-marker") {
				t.Fatal("invalid observation was accepted or reflected")
			}
		})
	}
	if _, err := serviceplan.Preview("gcp", append(recorded, '{', '}')); err == nil {
		t.Fatal("accepted a trailing document")
	}
}

func TestRejectInvalidInspectionPaths(t *testing.T) {
	const address = "google_cloud_run_v2_service.web"
	resources := map[string]serviceplan.Resource{
		address: {Kind: "service", ID: "service:web", Name: "web", Billable: true, CostAttributes: []string{
			"template.*.scaling.*.min_instance_count", "template.*.scaling.*.max_instance_count",
			"template.*.containers.*.resources.*.limits.cpu", "template.*.containers.*.resources.*.limits.memory",
		}},
	}
	for _, step := range []serviceplan.Step{{}, {Name: "bad", Index: true}, {Name: "4294967296", Index: true}} {
		inspection := serviceplan.Inspection{Unsupported: []string{}, Changes: []serviceplan.Change{{
			Address: address, Type: "google_cloud_run_v2_service", Action: "update", Sensitive: new(false),
			Attributes: []string{"template"}, Paths: [][]serviceplan.Step{{{Name: "template"}, step}},
		}}}
		if p, err := inspection.Preview("gcp", resources); err == nil || len(p.Actions) != 0 {
			t.Errorf("accepted invalid path step %+v", step)
		}
	}
}

func TestServiceScaling(t *testing.T) {
	for _, tc := range []struct {
		provider, kind, block, min, max, container string
		access                                     []serviceplan.Access
	}{
		{"aws", "aws_ecs_express_gateway_service", "scaling_target", "min_task_count", "max_task_count", "", nil},
		{"azure", "azurerm_container_app", "template", "min_replicas", "max_replicas", "template.*.container.*.",
			[]serviceplan.Access{{Field: "ingress.0.external_enabled", From: "internal ingress only", To: "internal ingress only"}}},
	} {
		t.Run(tc.provider, func(t *testing.T) {
			m := serviceplan.Resource{Kind: "service", Name: "web", ID: "service:web", Billable: true,
				CostAttributes: []string{tc.block + ".*." + tc.min, tc.block + ".*." + tc.max, tc.container + "cpu", tc.container + "memory"}}
			root, index, leaf := serviceplan.Step{Name: tc.block}, serviceplan.Step{Name: "0", Index: true}, serviceplan.Step{Name: tc.min}
			c := serviceplan.Change{Address: tc.kind + ".web", Type: tc.kind, Action: "update", Sensitive: new(false),
				Access: tc.access, Attributes: []string{tc.block}, Paths: [][]serviceplan.Step{{root, index, leaf}}}
			preview := func(c serviceplan.Change, m serviceplan.Resource) (serviceplan.Plan, error) {
				in := serviceplan.Inspection{Changes: []serviceplan.Change{c}, Unsupported: []string{}}
				return in.Preview(tc.provider, map[string]serviceplan.Resource{c.Address: m})
			}
			for _, action := range []string{"update", "replace", "import"} {
				resize := c
				resize.Action = action
				resize.UpdateOnImport = action == "import"
				p, err := preview(resize, m)
				want := serviceplan.Operation{Address: c.Address, Operation: action, UpdateOnImport: action == "import"}
				wantType := "update"
				if action == "replace" {
					wantType = "replace"
				}
				if err != nil || len(p.Actions) != 1 || p.Actions[0].Type != wantType ||
					!slices.Equal(p.Actions[0].Operations, []serviceplan.Operation{want}) ||
					!p.Actions[0].Billable || !p.Actions[0].RequiresConfirm ||
					!slices.Equal(p.Confirmations(), []string{"service:web"}) {
					t.Fatalf("expected confirmed %s for resize, got %+v, %v", action, p, err)
				}
			}
			adopt := c
			adopt.Action, adopt.Attributes, adopt.Paths = "import", []string{}, [][]serviceplan.Step{}
			p, err := preview(adopt, m)
			if err != nil || len(p.Actions) != 1 || p.Actions[0].Type != "update" || p.Actions[0].Billable ||
				!p.Actions[0].RequiresConfirm || !slices.Equal(p.Confirmations(), []string{"service:web"}) ||
				!slices.Equal(p.Actions[0].Operations, []serviceplan.Operation{{Address: c.Address, Operation: "import"}}) {
				t.Fatalf("expected confirmed adoption without a live update, got %+v, %v", p, err)
			}
			reject := func(reason string, change serviceplan.Change, mapping serviceplan.Resource) {
				t.Helper()
				if p, err := preview(change, mapping); err == nil || len(p.Actions) != 0 {
					t.Errorf("accepted %s", reason)
				}
			}
			missing := m
			missing.CostAttributes = m.CostAttributes[1:]
			reject("missing minimum cost", c, missing)
			cpu := []serviceplan.Step{{Name: "cpu"}}
			if tc.provider == "azure" {
				cpu = []serviceplan.Step{root, index, {Name: "container"}, {Name: "1", Index: true}, {Name: "cpu"}}
			}
			compute := c
			compute.Attributes, compute.Paths = []string{cpu[0].Name}, [][]serviceplan.Step{cpu}
			p, err = preview(compute, m)
			if err != nil || len(p.Actions) != 1 || !p.Actions[0].Billable || !p.Actions[0].RequiresConfirm {
				t.Fatalf("CPU resize lost confirmation: %+v, %v", p, err)
			}
			compute.Paths = [][]serviceplan.Step{append(cpu, serviceplan.Step{Name: "other"})}
			reject("nested CPU setting", compute, m)
			if tc.provider == "azure" {
				compute.Paths = [][]serviceplan.Step{cpu[:4]}
				reject("unknown container", compute, m)
				cpu[3].Index = false
				compute.Paths = [][]serviceplan.Step{cpu}
				reject("numeric container key", compute, m)
			}
			for reason, paths := range map[string][][]serviceplan.Step{
				"numeric map key": {{root, {Name: "0"}, leaf}},
				"second block":    {{root, {Name: "1", Index: true}, leaf}},
				"unknown parent":  {{root}},
				"mixed update":    {c.Paths[0], {root, index, {Name: "other"}}},
			} {
				bad := c
				bad.Paths = paths
				reject(reason, bad, m)
				bad.Action, bad.UpdateOnImport = "import", true
				reject("adoption with "+reason, bad, m)
			}
			bad := c
			bad.Action = "delete"
			reject("resize relabeled as a deletion", bad, m)
			bad = c
			bad.ConfirmAccess = true
			reject("access approval", bad, m)
			bad = c
			bad.Access = []serviceplan.Access{{Field: "ingress.0.external_enabled", From: "internal ingress only", To: "internet ingress enabled"}}
			reject("changed ingress", bad, m)
			bad.Access = []serviceplan.Access{{Field: "ingress.0.external_enabled", From: "private-marker", To: "private-marker"}}
			reject("unknown ingress", bad, m)
			if tc.provider == "azure" {
				bad.Access = nil
				reject("missing ingress", bad, m)
			}
		})
	}
}
