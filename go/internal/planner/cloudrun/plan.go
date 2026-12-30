// Package cloudrun previews the service actions in an observed OpenTofu plan.
// It has no credentials, saved plan artifact or apply capability.
package cloudrun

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

const service = "google_cloud_run_v2_service"
const invoker = "google_cloud_run_v2_service_iam_member"

// The engine adapter owns provider values and access classification. Only
// its parsed changes and the corresponding public resource mappings enter here.
type observation struct {
	Parsed struct {
		Changes     []change `json:"changes"`
		Unsupported []string `json:"unsupported"`
	} `json:"parsed"`
	Resources map[string]resource `json:"resources"`
}

type resource struct {
	ID             string   `json:"actionId"`
	Kind           string   `json:"kind"`
	Name           string   `json:"name"`
	Billable       bool     `json:"billable"`
	CostAttributes []string `json:"costAttributes"`
}

type change struct {
	Address        string   `json:"address"`
	Type           string   `json:"type"`
	Action         string   `json:"action"`
	UpdateOnImport bool     `json:"updateOnImport"`
	Attributes     []string `json:"changedAttributes"`
	Paths          [][]step `json:"changedAttributePaths"`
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
	if kind == service {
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

type step struct {
	name  string
	index bool
}

func (s *step) UnmarshalJSONFrom(d *jsontext.Decoder) error {
	t, err := d.ReadToken()
	if err != nil {
		return err
	}
	s.name = t.String()
	switch t.Kind() {
	case '"':
		if s.name != "" {
			return nil
		}
	case '0':
		s.index = true
		_, err := strconv.ParseUint(s.name, 10, 32)
		return err
	}
	return errors.New("invalid attribute path")
}

// An unknown parent includes every cost leaf below it. A numeric-looking
// map key is still a key, so only list indexes match a wildcard.
func overlaps(path []step, cost string) bool {
	for i, key := range strings.Split(cost, ".") {
		if i == len(path) {
			return true
		}
		if key == "*" {
			if !path[i].index {
				return false
			}
		} else if path[i].index || key != path[i].name {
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
	ID, Service, Type         string
	Operations                []Operation
	Fields                    []string
	Access                    []Access
	Billable, RequiresConfirm bool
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

func (c change) valid() bool {
	if !addressPattern.MatchString(c.Address) || !strings.HasPrefix(c.Address, c.Type+".") ||
		c.Paths == nil || c.Attributes == nil || c.Sensitive == nil || c.UpdateOnImport && c.Action != "import" {
		return false
	}
	// Losing a leaf can silently turn a chargeable update into an ordinary
	// one. The engine reports the distinct top-level attributes separately.
	var roots []string
	for _, path := range c.Paths {
		root := "*"
		if len(path) > 0 {
			root = path[0].name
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

// The captured mappings cover web services and their public invokers.
// A missing access review must not turn a grant into an ordinary update.
func (m resource) supports(c change) bool {
	if m.Kind != "service" || m.Name == "" || m.ID != "service:"+m.Name ||
		!m.Billable || len(m.CostAttributes) == 0 {
		return false
	}
	fields := make(map[string]bool)
	for _, fact := range c.Access {
		if !fact.recognized(c.Type) || fields[fact.Field] ||
			fact.From != fact.To && fact.To != "resource absent" && !c.ConfirmAccess {
			return false
		}
		fields[fact.Field] = true
	}
	switch c.Type {
	case service:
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

// Preview accepts a complete service observation, never a raw engine plan.
// Blockers accompany the visible actions so one valid service cannot hide
// an unsupported operation on another address.
func Preview(raw []byte) (Plan, error) {
	var in observation
	strict := json.UnmarshalFromFunc(func(d *jsontext.Decoder, _ any) error {
		if d.PeekKind() == 'n' {
			return errors.New("null observation member")
		}
		return errors.ErrUnsupported
	})
	if json.Unmarshal(raw, &in, json.RejectUnknownMembers(true), json.WithUnmarshalers(strict)) != nil ||
		in.Resources == nil || in.Parsed.Changes == nil || in.Parsed.Unsupported == nil ||
		len(in.Parsed.Changes)+len(in.Parsed.Unsupported) == 0 {
		return Plan{}, errors.New("incomplete Cloud Run observation")
	}
	var plan Plan
	seen := make(map[string]bool)
	for _, address := range in.Parsed.Unsupported {
		if !addressPattern.MatchString(address) || seen[address] {
			return Plan{}, errors.New("invalid unsupported address")
		}
		seen[address] = true
		plan.Blockers = append(plan.Blockers, fmt.Sprintf("OpenTofu proposed an unsupported action for %s; Hypervibe will not apply it.", address))
	}
	groups := make(map[string][]change)
	for _, c := range in.Parsed.Changes {
		if !c.valid() || seen[c.Address] {
			return Plan{}, errors.New("invalid or duplicate engine change")
		}
		seen[c.Address] = true
		m, ok := in.Resources[c.Address]
		if !ok {
			if c.Action == "delete" {
				plan.UnmanagedDeletes = append(plan.UnmanagedDeletes, c.Address)
			}
			if c.Action != "noop" {
				plan.Blockers = append(plan.Blockers, fmt.Sprintf("OpenTofu proposed %s for %s, which this plan does not manage.", c.Action, c.Address))
			}
			continue
		}
		if !m.supports(c) {
			return Plan{}, errors.New("unsupported Cloud Run mapping")
		}
		groups[m.ID] = append(groups[m.ID], c)
	}
	for address := range in.Resources {
		if !seen[address] {
			return Plan{}, errors.New("missing managed engine change")
		}
	}
	for id, changes := range groups {
		plan.Actions = append(plan.Actions, summarize(id, changes, in.Resources))
	}
	slices.SortFunc(plan.Actions, func(a, b Action) int { return strings.Compare(a.ID, b.ID) })
	return plan, nil
}

func summarize(id string, changes []change, mappings map[string]resource) Action {
	a := Action{ID: id, Service: mappings[changes[0].Address].Name, Type: "noop"}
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
					names[i] = step.name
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
