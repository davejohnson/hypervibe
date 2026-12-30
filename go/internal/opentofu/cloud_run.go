package opentofu

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"maps"
	"reflect"
	"slices"
	"strings"

	"github.com/davejohnson/hypervibe/go/internal/planner/cloudrun"
)

const (
	google  = "registry.opentofu.org/hashicorp/google"
	service = "google_cloud_run_v2_service"
	invoker = "google_cloud_run_v2_service_iam_member"
)

type resourceChange struct {
	Address  string         `json:"address"`
	Mode     string         `json:"mode"`
	Type     string         `json:"type"`
	Name     string         `json:"name"`
	Provider string         `json:"provider_name"`
	Deposed  jsontext.Value `json:"deposed"`
	Previous jsontext.Value `json:"previous_address"`
	Change   struct {
		Actions         []string       `json:"actions"`
		Before          map[string]any `json:"before"`
		After           map[string]any `json:"after"`
		Unknown         any            `json:"after_unknown"`
		BeforeSensitive any            `json:"before_sensitive"`
		AfterSensitive  any            `json:"after_sensitive"`
		Import          jsontext.Value `json:"importing"`
	} `json:"change"`
}

// Only attribute paths and closed access labels may leave the adapter.
type observation struct {
	Address    string            `json:"address"`
	Type       string            `json:"type"`
	Action     string            `json:"action"`
	Attributes []string          `json:"changedAttributes"`
	Paths      [][]any           `json:"changedAttributePaths"`
	Sensitive  bool              `json:"hasSensitiveValues"`
	Access     []cloudrun.Access `json:"access,omitempty"`
	Confirm    bool              `json:"accessNeedsApproval,omitzero"`
}

func parseCloudRun(scope cloudrun.InspectionScope, data []byte) (jsontext.Value, error) {
	var doc struct {
		Format  string           `json:"format_version"`
		Version string           `json:"terraform_version"`
		Errored *bool            `json:"errored"`
		Changes []resourceChange `json:"resource_changes"`
	}
	if json.Unmarshal(data, &doc) != nil || doc.Format != "1.2" || doc.Version != cloudrun.EngineVersion ||
		doc.Errored == nil || *doc.Errored || len(doc.Changes) == 0 || len(doc.Changes) != len(scope.Services) {
		return nil, errors.New("invalid OpenTofu plan")
	}
	var result struct {
		Changes     []observation `json:"changes"`
		Unsupported []string      `json:"unsupported"`
	}
	seen := make(map[string]bool)
	for _, row := range doc.Changes {
		c, ok := row.observe(scope)
		if !ok || seen[row.Address] {
			return nil, errors.New("unverified Cloud Run change")
		}
		seen[row.Address] = true
		result.Changes = append(result.Changes, c)
	}
	return json.Marshal(result)
}

func (r resourceChange) observe(scope cloudrun.InspectionScope) (observation, bool) {
	raw := r.Change
	name := scope.Services[r.Address]
	if name == "" || r.Address != r.Type+"."+r.Name || r.Provider != google || r.Mode != "managed" ||
		r.Type != service && r.Type != invoker || len(r.Deposed)+len(r.Previous)+len(raw.Import) != 0 {
		return observation{}, false
	}
	c := observation{Address: r.Address, Type: r.Type}
	switch {
	case slices.Equal(raw.Actions, []string{"no-op"}):
		c.Action = "noop"
	case slices.Equal(raw.Actions, []string{"create"}):
		c.Action = "create"
	case slices.Equal(raw.Actions, []string{"update"}):
		c.Action = "update"
	case slices.Equal(raw.Actions, []string{"delete"}):
		c.Action = "delete"
	case slices.Equal(raw.Actions, []string{"create", "delete"}), slices.Equal(raw.Actions, []string{"delete", "create"}):
		c.Action = "replace"
	default:
		return observation{}, false
	}
	// State moves, imports and partially known identities need independent
	// ownership evidence. Never infer their target from an address alone.
	matches := func(values map[string]any) bool {
		if values["project"] != scope.Project || values["location"] != scope.Region || values["name"] != name {
			return false
		}
		if r.Type == invoker {
			return strings.HasSuffix(r.Name, "_public") && values["member"] == "allUsers" &&
				values["role"] == "roles/run.invoker" && unconditional(values)
		}
		id, known := values["id"]
		return !known || id == "projects/"+scope.Project+"/locations/"+scope.Region+"/services/"+name
	}
	if (raw.Before == nil) != (c.Action == "create") || (raw.After == nil) != (c.Action == "delete") ||
		raw.Before != nil && !matches(raw.Before) || raw.After != nil && !matches(raw.After) {
		return observation{}, false
	}
	for i, mask := range []any{raw.BeforeSensitive, raw.AfterSensitive, raw.Unknown} {
		flag, ok := marked(mask, 0)
		if !ok || hidden(mask, "project") || hidden(mask, "location") || hidden(mask, "name") {
			return observation{}, false
		}
		if r.Type == invoker {
			fields, _ := mask.(map[string]any)
			if hidden(mask, "member") || hidden(mask, "role") || !unconditional(fields) {
				return observation{}, false
			}
		}
		if i < 2 && flag {
			c.Sensitive = true
		}
	}
	if c.Action != "noop" {
		if !c.diff(raw.Before, raw.After, raw.Unknown, nil) {
			return observation{}, false
		}
		roots := make(map[string]bool)
		for _, path := range c.Paths {
			field, ok := path[0].(string)
			if !ok {
				return observation{}, false
			}
			roots[field] = true
		}
		c.Attributes = slices.Sorted(maps.Keys(roots))
	}
	r.access(&c)
	return c, true
}

// The Cloud Run builder owns only an unconditional public invocation grant.
func unconditional(fields map[string]any) bool {
	condition, present := fields["condition"]
	list, ok := condition.([]any)
	return !present || ok && len(list) == 0
}

// Masks have the shape of the value they describe or mark a whole subtree.
func marked(value any, depth int) (bool, bool) {
	if depth > 64 {
		return false, false
	}
	anySet := false
	switch v := value.(type) {
	case bool:
		return v, true
	case map[string]any:
		for _, child := range v {
			set, ok := marked(child, depth+1)
			if !ok {
				return false, false
			}
			anySet = anySet || set
		}
	case []any:
		for _, child := range v {
			set, ok := marked(child, depth+1)
			if !ok {
				return false, false
			}
			anySet = anySet || set
		}
	default:
		return false, false
	}
	return anySet, true
}

func hidden(mask any, key string) bool {
	if m, ok := mask.(map[string]any); ok {
		v, found := m[key]
		return found && v != false
	}
	return mask != false
}

// Missing and an explicit null have different meanings in provider objects.
// Keep list indexes numeric so map keys like "0" cannot match a cost wildcard.
type missing struct{}

func (c *observation) diff(before, after, unknown any, path []any) bool {
	if len(path) > 64 || len(c.Paths) >= 8192 {
		return false
	}
	if unknown != true {
		keys := make(map[string]bool)
		length := 0
		for _, item := range []any{before, after, unknown} {
			switch v := item.(type) {
			case map[string]any:
				for key := range v {
					keys[key] = true
				}
			case []any:
				length = max(length, len(v))
			}
		}
		if length > 0 {
			if len(keys) > 0 {
				return false
			}
			at := func(v any, i int) any {
				if a, ok := v.([]any); ok && i < len(a) {
					return a[i]
				}
				return missing{}
			}
			for i := range length {
				if !c.diff(at(before, i), at(after, i), at(unknown, i), append(path, i)) {
					return false
				}
			}
			return true
		}
		if len(keys) > 0 {
			at := func(v any, key string) any {
				m, _ := v.(map[string]any)
				if x, ok := m[key]; ok {
					return x
				}
				return missing{}
			}
			for _, key := range slices.Sorted(maps.Keys(keys)) {
				if key == "" || !c.diff(at(before, key), at(after, key), at(unknown, key), append(path, key)) {
					return false
				}
			}
			return true
		}
		if reflect.DeepEqual(before, after) {
			return true
		}
	}
	if len(path) == 0 {
		return false
	}
	c.Paths = append(c.Paths, slices.Clone(path))
	return true
}

func (r resourceChange) access(c *observation) {
	raw := r.Change
	if r.Type == service {
		if c.Action != "update" && c.Action != "replace" {
			return
		}
		for _, key := range []string{"ingress", "iap_enabled"} {
			if !slices.Contains(c.Attributes, key) {
				continue
			}
			to := "access rule changed, details not reviewed"
			if enabled, ok := raw.After[key].(bool); ok && key == "iap_enabled" && !hidden(raw.Unknown, key) && !hidden(raw.AfterSensitive, key) {
				to = "Google sign-in turned off"
				if enabled {
					to = "Google sign-in required"
				}
			}
			c.Access = append(c.Access, cloudrun.Access{Field: key, From: "existing access rule", To: to})
			c.Confirm = true
		}
		return
	}
	// Both sides have already been checked against the public binding.
	for _, fact := range []cloudrun.Access{
		{Field: "member", From: "anyone on the internet"},
		{Field: "role", From: "permission to invoke this service"},
	} {
		fact.To = fact.From
		if raw.Before == nil {
			fact.From = "resource absent"
			c.Confirm = true
		}
		if raw.After == nil {
			fact.To = "resource absent"
		}
		c.Access = append(c.Access, fact)
	}
}
