package cloudrun

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"maps"
	"slices"
	"strings"
)

// Target comes from the selected local run and independently resolved GCP
// environment. Configuration must be rebuilt, never copied from the saved file.
type Target struct {
	ProjectID, EnvironmentID, PlanID, EnginePlanID string
	SpecRevision                                   int64
	GCPProjectID, Region                           string
	ServiceIDs                                     map[string]string
	Generations                                    map[string]string
	Configuration                                  jsontext.Value
}

const EngineVersion = "1.13.9"
const GoogleVersion = "8.9.0"

// InspectionScope binds each engine address to its native service name.
type InspectionScope struct {
	Project, Region string
	Services        map[string]string
}

// Inspect returns parsed, value-free changes for the exact saved plan bytes.
type Inspect func(context.Context, InspectionScope, []byte) (jsontext.Value, error)

type review struct {
	Kind            string           `json:"kind"`
	Scope           string           `json:"scope"`
	EnvironmentName string           `json:"environmentName"`
	SpecRevision    int64            `json:"specRevision"`
	Fingerprint     jsontext.Value   `json:"observedFingerprint"`
	Unmanaged       []jsontext.Value `json:"unmanaged"`
	Warnings        []string         `json:"warnings"`
	Engine          struct {
		PlanID string `json:"planId"`
		State  struct {
			Provider      string `json:"provider"`
			ProjectID     string `json:"projectId"`
			EnvironmentID string `json:"environmentId"`
			Partition     string `json:"partition"`
		} `json:"state"`
		Project     string                    `json:"gcpProjectId"`
		Region      string                    `json:"region"`
		Generations map[string]string         `json:"observedGenerations"`
		Claims      map[string]jsontext.Value `json:"domainClaims"`
		Cancelled   map[string]jsontext.Value `json:"cancelledDomainProofs"`
	} `json:"engine"`
	Actions       []reviewAction `json:"actions"`
	Confirmations []string       `json:"reviewConfirmActions"`
}

type reviewAction struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Resource struct {
		Kind     string `json:"kind"`
		Name     string `json:"name"`
		Provider string `json:"provider"`
	} `json:"resource"`
	Verified        bool     `json:"verified"`
	Reason          string   `json:"reason"`
	Diff            []Access `json:"diff"`
	Billable        bool     `json:"billable"`
	RequiresConfirm bool     `json:"requiresConfirm"`
	Metadata        struct {
		Access  []Access `json:"access"`
		Adopt   bool     `json:"engineAdopt"`
		Segment *segment `json:"engineSegment"`
	} `json:"metadata"`
}

type segment struct {
	ID              string            `json:"id"`
	Engine          string            `json:"engine"`
	PlanDigest      string            `json:"planDigest"`
	ConfigDigest    string            `json:"configurationDigest"`
	Version         string            `json:"engineVersion"`
	Providers       map[string]string `json:"providerVersions"`
	Addresses       []string          `json:"addresses"`
	Operations      map[string]string `json:"operations"`
	UpdatedOnImport []string          `json:"updatedOnImport"`
}

func (r review) matches(t Target) bool {
	e := r.Engine
	for _, a := range r.Actions {
		if t.ServiceIDs[a.Resource.Name] == "" || t.Generations[a.Resource.Name] == "" {
			return false
		}
	}
	return r.Kind == "hv_plan" && r.Scope == "infrastructure-engine" && r.EnvironmentName != "" &&
		r.SpecRevision == t.SpecRevision && r.Fingerprint.Kind() == 'n' &&
		r.Unmanaged != nil && len(r.Unmanaged) == 0 && r.Warnings != nil && r.Confirmations != nil &&
		e.PlanID == t.EnginePlanID && e.Project == t.GCPProjectID && e.Region == t.Region &&
		e.State.Provider == "gcp" && e.State.Partition == "environment" &&
		e.State.ProjectID == t.ProjectID && e.State.EnvironmentID == t.EnvironmentID &&
		e.Generations != nil && t.Generations != nil && maps.Equal(e.Generations, t.Generations) &&
		e.Claims != nil && len(e.Claims) == 0 && e.Cancelled != nil && len(e.Cancelled) == 0
}

func digest(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

type configuration struct {
	Files     jsontext.Value `json:"files"`
	Resources jsontext.Value `json:"resources"`
	scope     InspectionScope
}

func (c *configuration) bindServices(t Target) bool {
	var files struct {
		CloudRun struct {
			Resource struct {
				Services map[string]struct {
					Name     string `json:"name"`
					Project  string `json:"project"`
					Location string `json:"location"`
				} `json:"google_cloud_run_v2_service"`
			} `json:"resource"`
		} `json:"cloudrun.tf.json"`
	}
	var mappings map[string]resource
	if json.Unmarshal(c.Files, &files) != nil || json.Unmarshal(c.Resources, &mappings) != nil {
		return false
	}
	services := files.CloudRun.Resource.Services
	if len(services) == 0 || len(services) != len(t.ServiceIDs) {
		return false
	}
	seen := make(map[string]bool)
	for key, svc := range services {
		name := mappings[service+"."+key].Name
		if seen[name] || svc.Name == "" || svc.Name != t.ServiceIDs[name] || svc.Project != t.GCPProjectID || svc.Location != t.Region {
			return false
		}
		seen[name] = true
	}
	c.scope = InspectionScope{Project: t.GCPProjectID, Region: t.Region, Services: make(map[string]string)}
	for address, m := range mappings {
		if !seen[m.Name] {
			return false
		}
		c.scope.Services[address] = t.ServiceIDs[m.Name]
	}
	return true
}

func checkedConfiguration(t Target, config jsontext.Value) (configuration, error) {
	// The native configuration digest covers only files. Changing a mapping
	// can change which service or cost policy an operation is reviewed under.
	expected := t.Configuration.Clone()
	config = config.Clone()
	var saved configuration
	order := jsontext.ReorderRawObjects(true)
	if expected.Format(order) != nil || config.Format(order) != nil || !bytes.Equal(expected, config) ||
		json.Unmarshal(config, &saved, json.RejectUnknownMembers(true)) != nil || !saved.bindServices(t) {
		return configuration{}, errors.New("saved Cloud Run configuration does not match target")
	}
	return saved, nil
}

func (r review) matchesFiles(t Target, file []byte, saved configuration) bool {
	planHash, configHash := digest(file), digest(saved.Files)
	mutating := false
	for _, a := range r.Actions {
		s := a.Metadata.Segment
		if a.Type == "noop" {
			if s != nil {
				return false
			}
			continue
		}
		if s == nil || s.ID != "opentofu:"+t.EnginePlanID || s.Engine != "opentofu" ||
			s.PlanDigest != planHash || s.ConfigDigest != configHash || s.Version != EngineVersion ||
			len(s.Providers) != 1 || s.Providers["hashicorp/google"] != GoogleVersion {
			return false
		}
		mutating = true
	}
	return mutating
}

func (a reviewAction) matches(want Action) bool {
	if a.ID != want.ID || a.Type != want.Type || !a.Verified || a.Resource.Name != want.Service ||
		a.Resource.Kind != "service" || a.Resource.Provider != "gcp" || a.Billable != want.Billable ||
		a.RequiresConfirm != want.RequiresConfirm || !slices.Equal(a.Metadata.Access, want.Access) {
		return false
	}
	diff := make([]Access, len(want.Fields))
	for i, field := range want.Fields {
		diff[i].Field = field
	}
	// Changed access facts follow the ordinary field names in the native diff.
	n := len(diff)
	for _, fact := range slices.Backward(want.Access) {
		if fact.From != fact.To {
			if n == 0 || diff[n-1].Field != fact.Field {
				return false
			}
			n--
			diff[n] = fact
		}
	}
	if !slices.Equal(a.Diff, diff) {
		return false
	}
	s := a.Metadata.Segment
	if want.Type == "noop" {
		return s == nil && !a.Metadata.Adopt && a.Reason == "OpenTofu reports no changes."
	}
	if s == nil || len(s.Addresses) != len(want.Operations) || len(s.Operations) != len(want.Operations) {
		return false
	}
	var operations, updated []string
	adopt := false
	for i, op := range want.Operations {
		if s.Addresses[i] != op.Address || s.Operations[op.Address] != op.Operation {
			return false
		}
		description := op.Operation + " " + op.Address
		if op.Operation == "import" {
			adopt = true
			description = "adopt the explicitly selected existing " + op.Address
			if op.UpdateOnImport {
				updated = append(updated, op.Address)
				description += " and update its settings"
			}
		}
		operations = append(operations, description)
	}
	return a.Metadata.Adopt == adopt && slices.Equal(s.UpdatedOnImport, updated) &&
		a.Reason == "OpenTofu will "+strings.Join(operations, ", ")+"."
}

// CheckReview compares a browser-approved document with every operation,
// including changes that need no separate confirmation. It grants no authority.
func CheckReview(ctx context.Context, t Target, raw, file, config []byte, inspect Inspect) error {
	var r review
	strict := json.UnmarshalFromFunc(func(d *jsontext.Decoder, _ any) error {
		if d.PeekKind() == 'n' && d.StackPointer() != "/observedFingerprint" {
			return errors.New("null review member")
		}
		return errors.ErrUnsupported
	})
	if json.Unmarshal(raw, &r, json.RejectUnknownMembers(true), json.WithUnmarshalers(strict)) != nil || !r.matches(t) {
		return errors.New("unsupported or stale Cloud Run review")
	}
	saved, err := checkedConfiguration(t, config)
	if err != nil {
		return err
	}
	if !r.matchesFiles(t, file, saved) {
		return errors.New("saved Cloud Run files or versions do not match review")
	}
	if inspect == nil || ctx.Err() != nil {
		return errors.New("cannot inspect saved Cloud Run plan")
	}
	parsed, err := inspect(ctx, saved.scope, file)
	if err != nil {
		return errors.New("saved Cloud Run inspection failed")
	}
	observation, err := json.Marshal(map[string]jsontext.Value{"parsed": parsed, "resources": saved.Resources})
	if err != nil {
		return errors.New("invalid Cloud Run inspection")
	}
	p, err := Preview(observation)
	if err != nil || len(p.Blockers) != 0 || len(p.UnmanagedDeletes) != 0 || len(r.Actions) != len(p.Actions) {
		return errors.New("incomplete or blocked Cloud Run plan")
	}
	slices.SortFunc(r.Actions, func(a, b reviewAction) int { return strings.Compare(a.ID, b.ID) })
	for i, a := range r.Actions {
		if !a.matches(p.Actions[i]) {
			return errors.New("Cloud Run action differs from review")
		}
	}
	slices.Sort(r.Confirmations)
	if !slices.Equal(p.Confirmations(), r.Confirmations) {
		return errors.New("Cloud Run confirmations differ from review")
	}
	return ctx.Err()
}
