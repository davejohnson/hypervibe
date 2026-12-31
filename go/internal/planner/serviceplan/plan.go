// Package serviceplan previews service actions and checks saved Cloud Run reviews.
// It has no credentials or apply capability.
package serviceplan

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

const cloudRun = "google_cloud_run_v2_service"
const invoker = "google_cloud_run_v2_service_iam_member"

// Inspection carries paths and closed access labels. Provider values stay
// inside the engine adapter.
type Inspection struct {
	Changes     []Change `json:"changes"`
	Unsupported []string `json:"unsupported"`
}

type Resource struct {
	ID              string   `json:"actionId"`
	Kind            string   `json:"kind"`
	Name            string   `json:"name"`
	Billable        bool     `json:"billable"`
	RequiresConfirm bool     `json:"requiresConfirm"`
	CostAttributes  []string `json:"costAttributes"`
}

type Change struct {
	Address        string   `json:"address"`
	Type           string   `json:"type"`
	Action         string   `json:"action"`
	UpdateOnImport bool     `json:"updateOnImport"`
	Attributes     []string `json:"changedAttributes"`
	Paths          [][]Step `json:"changedAttributePaths"`
	Sensitive      *bool    `json:"hasSensitiveValues"`
	Access         []Access `json:"access"`
	ConfirmAccess  bool     `json:"accessNeedsApproval"`
}

type Access struct {
	Field string `json:"field"`
	From  string `json:"from"`
	To    string `json:"to"`
}

// Only the closed labels produced by reviewedAccess for a web service
// and its public invoker may cross the plan boundary.
func (f Access) recognized(kind string) bool {
	if kind == cloudRun {
		if f.From != "existing access rule" {
			return false
		}
		if f.Field == "iap_enabled" && (f.To == "Google sign-in required" || f.To == "Google sign-in turned off") {
			return true
		}
		return (f.Field == "ingress" || f.Field == "iap_enabled") && f.To == "access rule changed, details not reviewed"
	}
	if kind != invoker || (f.Field != "member" && f.Field != "role") {
		return false
	}
	allowed := func(label string) bool {
		switch label {
		case "resource absent", "unknown", "changed to a value the review cannot read":
			return true
		case "anyone on the internet", "any authenticated Google identity":
			return f.Field == "member"
		case "permission to invoke this service":
			return f.Field == "role"
		}
		return false
	}
	return allowed(f.From) && allowed(f.To)
}

type Step struct {
	Name  string
	Index bool
}

func (s *Step) UnmarshalJSONFrom(d *jsontext.Decoder) error {
	t, err := d.ReadToken()
	if err != nil {
		return err
	}
	if t.Kind() != '"' && t.Kind() != '0' {
		return errors.New("invalid attribute path")
	}
	*s = Step{Name: t.String(), Index: t.Kind() == '0'}
	return nil
}

func (s Step) valid() bool {
	if !s.Index {
		return s.Name != ""
	}
	n, err := strconv.ParseUint(s.Name, 10, 32)
	return err == nil && strconv.FormatUint(n, 10) == s.Name
}

func (s Step) MarshalJSONTo(e *jsontext.Encoder) error {
	if !s.valid() {
		return errors.New("invalid attribute path")
	}
	if s.Index {
		return e.WriteValue(jsontext.Value(s.Name))
	}
	return e.WriteToken(jsontext.String(s.Name))
}

// An unknown parent includes every cost leaf below it. A numeric-looking
// map key is still a key, so only list indexes match a wildcard.
func overlaps(path []Step, cost string) bool {
	for i, key := range strings.Split(cost, ".") {
		if i == len(path) {
			return true
		}
		if key == "*" {
			if !path[i].Index {
				return false
			}
		} else if path[i].Index || key != path[i].Name {
			return false
		}
	}
	return true
}

type Operation struct {
	Address        string `json:"address"`
	Operation      string `json:"operation"`
	UpdateOnImport bool   `json:"updateOnImport,omitzero"`
}

type Action struct {
	ID, Provider, Service, Type string
	Operations                  []Operation
	Fields                      []string
	Access                      []Access
	Billable, RequiresConfirm   bool
}

type Plan struct {
	Actions                    []Action
	Blockers, UnmanagedDeletes []string
}

func (p Plan) Confirmations() []string {
	var ids []string
	for _, a := range p.Actions {
		if a.Type != "noop" && (a.Billable || a.RequiresConfirm) {
			ids = append(ids, a.ID)
		}
	}
	return ids
}

var addressPattern = regexp.MustCompile(`^[a-z][a-z0-9_]*\.[a-z_][a-z0-9_]*$`)
var nonKeyChar = regexp.MustCompile(`[^a-z0-9_]`)

func (c Change) valid() bool {
	if !addressPattern.MatchString(c.Address) || !strings.HasPrefix(c.Address, c.Type+".") ||
		c.Paths == nil || c.Attributes == nil || c.Sensitive == nil || c.UpdateOnImport && c.Action != "import" {
		return false
	}
	// Losing a leaf can silently turn a chargeable update into an ordinary
	// one. The engine reports the distinct top-level attributes separately.
	var roots []string
	for _, path := range c.Paths {
		if path == nil || slices.ContainsFunc(path, func(s Step) bool { return !s.valid() }) {
			return false
		}
		root := "*"
		if len(path) > 0 {
			root = path[0].Name
		}
		roots = append(roots, root)
	}
	slices.Sort(roots)
	if !slices.Equal(slices.Compact(roots), c.Attributes) {
		return false
	}
	switch c.Action {
	case "noop":
		return len(c.Paths) == 0 && !c.ConfirmAccess
	case "update":
		return len(c.Paths) != 0
	case "import":
		return c.UpdateOnImport == (len(c.Paths) != 0)
	case "create", "replace", "delete":
		return true
	default:
		return false
	}
}

func (m Resource) supports(provider string, c Change, resources map[string]Resource) bool {
	if m.Kind != "service" || m.Name == "" || m.ID != "service:"+m.Name {
		return false
	}
	// The three builders use the same service key. A different service
	// must not supply the confirmation just because its ID matches its name.
	key := nonKeyChar.ReplaceAllString(strings.ToLower(m.Name), "_")
	if c.Type == invoker {
		// Engine keys lose case, but approval IDs must agree exactly.
		if service, ok := resources[cloudRun+"."+key]; ok && service.ID != m.ID {
			return false
		}
		key += "_public"
	}
	if c.Address != c.Type+"."+key {
		return false
	}
	if (c.Action == "delete" || c.Action == "import") && (c.ConfirmAccess && !c.UpdateOnImport || slices.Contains(c.Attributes, "*")) {
		return false
	}
	if m.RequiresConfirm && (c.Action != "delete" || provider == "gcp") {
		return false
	}
	switch provider {
	case "aws":
		return c.Type == "aws_ecs_express_gateway_service" && c.reviewedAWSNetwork() &&
			m.serviceChange(c, "primary_container.*.environment.*.value",
				"scaling_target.*.min_task_count", "scaling_target.*.max_task_count", "cpu", "memory")
	case "azure":
		return c.Type == "azurerm_container_app" && c.reviewedAzureIngress() &&
			m.serviceChange(c, "template.*.container.*.env.*.value",
				"template.*.min_replicas", "template.*.max_replicas",
				"template.*.container.*.cpu", "template.*.container.*.memory")
	case "gcp":
		if !c.reviewedCloudRun() {
			return false
		}
		// Retired services and worker migrations omit the cost paths.
		return c.Action == "delete" && m.CostAttributes == nil ||
			m.priced("template.*.scaling.*.min_instance_count", "template.*.scaling.*.max_instance_count",
				"template.*.containers.*.resources.*.limits.cpu", "template.*.containers.*.resources.*.limits.memory")
	}
	return false
}

// The parser reports network changes on existing gateways only.
func (c Change) reviewedAWSNetwork() bool {
	if (c.Action == "create" || c.Action == "delete") &&
		(!slices.Contains(c.Attributes, "service_name") || !slices.Contains(c.Attributes, "network_configuration")) {
		return false
	}
	if c.Action == "replace" && slices.Contains(c.Attributes, "network_configuration") {
		return c.ConfirmAccess && len(c.Access) == 1 && c.Access[0] == (Access{
			Field: "network_configuration", From: "existing access rule", To: "access rule changed, details not reviewed",
		})
	}
	return !c.ConfirmAccess && len(c.Access) == 0
}

// Container Apps include the current ingress even for a no-op.
func (c Change) reviewedAzureIngress() bool {
	const public = "internet ingress enabled"
	const internal = "internal ingress only"
	if len(c.Access) != 1 || c.Access[0].Field != "ingress.0.external_enabled" {
		return false
	}
	f := c.Access[0]
	changed := false
	for _, path := range c.Paths {
		if len(path) == 0 || path[0].Name != "ingress" {
			continue
		}
		// An unknown ingress block cannot prove that access stayed the same.
		if len(path) < 3 || path[1] != (Step{Name: "0", Index: true}) {
			return false
		}
		if path[2].Name == "external_enabled" {
			if len(path) != 3 || changed {
				return false
			}
			changed = true
		}
	}
	if c.Action == "delete" {
		return slices.Contains(c.Attributes, "name") && changed && (f.From == public || f.From == internal) && f.To == "resource absent"
	}
	if f.To != public && f.To != internal {
		return false
	}
	if c.Action == "create" {
		return slices.Contains(c.Attributes, "name") && changed && f.From == "resource absent" && c.ConfirmAccess == (f.To == public)
	}
	return (f.From == public || f.From == internal) && changed == (f.From != f.To) && c.ConfirmAccess == changed
}

func (m Resource) priced(costs ...string) bool {
	for _, cost := range costs {
		if !slices.Contains(m.CostAttributes, cost) {
			return false
		}
	}
	return m.Billable
}

func (m Resource) serviceChange(c Change, envValue string, costs ...string) bool {
	// A recovered declaration can omit pricing entirely. If pricing is
	// present, it still has to belong to this provider.
	if c.Action == "delete" && !m.Billable && m.CostAttributes == nil {
		return m.RequiresConfirm
	}
	if !m.priced(costs...) {
		return false
	}
	if c.Action != "update" && !c.UpdateOnImport {
		return !slices.Contains(c.Attributes, "*")
	}
	// An unknown parent could also hide unrelated changes.
	fields := append(costs, envValue)
	for _, path := range c.Paths {
		if len(path) > 1 && path[1].Name != "0" {
			return false
		}
		if !slices.ContainsFunc(fields, func(field string) bool {
			return len(path) == strings.Count(field, ".")+1 && overlaps(path, field)
		}) {
			return false
		}
	}
	return true
}

// A missing access review must not turn a grant into an ordinary update.
func (c Change) reviewedCloudRun() bool {
	fields := make(map[string]bool)
	for _, fact := range c.Access {
		if c.Action == "delete" && (fact.From == "resource absent" || fact.To != "resource absent") {
			return false
		}
		if !fact.recognized(c.Type) || fields[fact.Field] ||
			fact.From != fact.To && fact.To != "resource absent" && !c.ConfirmAccess {
			return false
		}
		fields[fact.Field] = true
	}
	switch c.Type {
	case cloudRun:
		if c.Action == "delete" {
			return slices.Contains(c.Attributes, "name")
		}
		if c.Action == "update" || c.Action == "replace" || c.UpdateOnImport {
			for _, key := range []string{"ingress", "iap_enabled"} {
				if slices.Contains(c.Attributes, key) && !fields[key] {
					return false
				}
			}
		}
		return true
	case invoker:
		return strings.HasSuffix(c.Address, "_public") && fields["member"] && fields["role"] &&
			(c.Action != "create" || c.ConfirmAccess)
	}
	return false
}

func decode(raw []byte, dst any) error {
	strict := json.UnmarshalFromFunc(func(d *jsontext.Decoder, _ any) error {
		if d.PeekKind() == 'n' && d.StackPointer() != "/observedFingerprint" {
			return errors.New("unexpected null member")
		}
		return errors.ErrUnsupported
	})
	return json.Unmarshal(raw, dst, json.RejectUnknownMembers(true), json.WithUnmarshalers(strict))
}

// Preview reads a recorded observation from the TypeScript engine.
func Preview(provider string, raw []byte) (Plan, error) {
	var in struct {
		Parsed    *Inspection         `json:"parsed"`
		Resources map[string]Resource `json:"resources"`
	}
	if decode(raw, &in) != nil {
		return Plan{}, errors.New("incomplete service observation")
	}
	return in.Parsed.Preview(provider, in.Resources)
}

// Blockers accompany the visible actions so one valid service cannot hide
// an unsupported operation on another address.
func (in *Inspection) Preview(provider string, resources map[string]Resource) (Plan, error) {
	if provider != "aws" && provider != "azure" && provider != "gcp" {
		return Plan{}, errors.New("unsupported service provider")
	}
	if in == nil || resources == nil || in.Changes == nil || in.Unsupported == nil || len(in.Changes)+len(in.Unsupported) == 0 {
		return Plan{}, errors.New("incomplete service observation")
	}
	var plan Plan
	seen := make(map[string]bool)
	for _, address := range in.Unsupported {
		if !addressPattern.MatchString(address) || seen[address] {
			return Plan{}, errors.New("invalid unsupported address")
		}
		seen[address] = true
		plan.Blockers = append(plan.Blockers, fmt.Sprintf("OpenTofu proposed an unsupported action for %s; Hypervibe will not apply it.", address))
	}
	groups := make(map[string][]Change)
	for _, c := range in.Changes {
		if !c.valid() || seen[c.Address] {
			return Plan{}, errors.New("invalid or duplicate engine change")
		}
		seen[c.Address] = true
		m, ok := resources[c.Address]
		if !ok {
			if c.Action == "delete" {
				plan.UnmanagedDeletes = append(plan.UnmanagedDeletes, c.Address)
			}
			if c.Action != "noop" {
				plan.Blockers = append(plan.Blockers, fmt.Sprintf("OpenTofu proposed %s for %s, which this plan does not manage.", c.Action, c.Address))
			}
			continue
		}
		if !m.supports(provider, c, resources) {
			return Plan{}, errors.New("unsupported service mapping")
		}
		groups[m.ID] = append(groups[m.ID], c)
	}
	for address := range resources {
		if !seen[address] {
			return Plan{}, errors.New("missing managed engine change")
		}
	}
	for id, changes := range groups {
		plan.Actions = append(plan.Actions, summarize(provider, id, changes, resources))
	}
	slices.SortFunc(plan.Actions, func(a, b Action) int { return strings.Compare(a.ID, b.ID) })
	return plan, nil
}

func summarize(provider, id string, changes []Change, mappings map[string]Resource) Action {
	a := Action{ID: id, Provider: provider, Service: mappings[changes[0].Address].Name, Type: "noop"}
	var creates, deletes, replaces bool
	for _, c := range changes {
		for _, fact := range c.Access {
			fact.Field = c.Address + "." + fact.Field
			a.Access = append(a.Access, fact)
		}
		if c.Action == "noop" {
			continue
		}
		a.Operations = append(a.Operations, Operation{c.Address, c.Action, c.UpdateOnImport})
		creates = creates || c.Action == "create"
		deletes = deletes || c.Action == "delete"
		replaces = replaces || c.Action == "replace"
		if c.Action == "import" || c.ConfirmAccess {
			a.RequiresConfirm = true
		}
		if c.Action == "update" || c.Action == "replace" || c.UpdateOnImport {
			var fields []string
			for _, path := range c.Paths {
				for _, cost := range mappings[c.Address].CostAttributes {
					if c.Action != "replace" && overlaps(path, cost) {
						a.Billable, a.RequiresConfirm = true, true
					}
				}
				names := make([]string, len(path))
				for i, step := range path {
					names[i] = step.Name
				}
				field := strings.Join(names, ".")
				if field == "" {
					field = "*"
				}
				fields = append(fields, c.Type+"."+field)
			}
			slices.Sort(fields)
			a.Fields = append(a.Fields, slices.Compact(fields)...)
		}
	}
	for _, fact := range a.Access {
		if fact.From != fact.To {
			a.Fields = append(a.Fields, fact.Field)
		}
	}
	switch {
	case deletes && !creates:
		a.Type, a.RequiresConfirm = "destroy", true
	case replaces || creates && deletes:
		a.Type, a.RequiresConfirm = "replace", true
	case creates:
		a.Type = "create"
	case len(a.Operations) > 0:
		a.Type = "update"
	}
	a.Billable = a.Billable || !deletes && (creates || replaces)
	return a
}
