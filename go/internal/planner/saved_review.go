package planner

import (
	"crypto/sha256"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"strings"
)

// The native review contains the provider's target, not just a report or
// a set of confirmation IDs. Only decode fields the candidate can compare.
type savedVolumeAction struct {
	ID       string `json:"id"`
	Resource struct {
		Kind     string `json:"kind"`
		Name     string `json:"name"`
		Provider string `json:"provider"`
	} `json:"resource"`
	Type            VolumeOperation `json:"type"`
	Verified        bool            `json:"verified"`
	Reason          string          `json:"reason"`
	DataBearing     bool            `json:"dataBearing"`
	RequiresConfirm bool            `json:"requiresConfirm"`
	Billable        *bool           `json:"billable"`
	DependsOn       []string        `json:"dependsOn"`
	Metadata        struct {
		Operation  string `json:"operation"`
		Component  string `json:"component"`
		ExternalID string `json:"externalId"`
		Target     struct {
			ProjectID     string `json:"projectId"`
			EnvironmentID string `json:"environmentId"`
			ServiceID     string `json:"serviceId"`
			MountPath     string `json:"mountPath"`
			InstanceScope struct {
				AccountID string `json:"accountId"`
			} `json:"instanceScope"`
		} `json:"target"`
	} `json:"metadata"`
}

// DecodeVolumeReview restores proposals only. CheckApproval still has to
// compare the complete original review to a freshly observed plan.
func DecodeVolumeReview(scope ReviewScope, raw []byte) (VolumeReview, error) {
	var doc struct {
		Kind        string              `json:"kind"`
		Scope       string              `json:"scope"`
		Environment string              `json:"environmentName"`
		Revision    int64               `json:"specRevision"`
		Fingerprint string              `json:"observedFingerprint"`
		Actions     []savedVolumeAction `json:"actions"`
		Warnings    []string            `json:"warnings"`
		Unmanaged   []struct {
			Kind   *string `json:"kind"`
			Name   *string `json:"name"`
			Detail string  `json:"detail"`
		} `json:"unmanaged"`
	}
	strict := json.UnmarshalFromFunc(func(dec *jsontext.Decoder, _ any) error {
		if dec.PeekKind() == 'n' {
			return errors.New("null review member")
		}
		return errors.ErrUnsupported
	})
	if sha256.Sum256(raw) != scope.SavedPlanHash ||
		json.Unmarshal(raw, &doc, json.RejectUnknownMembers(true), json.WithUnmarshalers(strict)) != nil || doc.Kind != "hv_plan" ||
		doc.Scope != "service-volumes" || doc.Revision != scope.SpecRevision || doc.Revision > 1<<53-1 ||
		doc.Fingerprint != scope.StateRevision || strings.TrimSpace(doc.Environment) == "" || len(doc.Actions) == 0 {
		return VolumeReview{}, errors.New("unsupported volume review")
	}
	for _, item := range doc.Unmanaged {
		if item.Kind == nil || item.Name == nil {
			return VolumeReview{}, errors.New("missing unmanaged resource identity")
		}
	}
	var plan VolumePlan
	var components []VolumeComponent
	bindings := map[string]VolumeBinding{}
	name := doc.Actions[0].Resource.Name
	target := doc.Actions[0].target()
	for _, row := range doc.Actions {
		meta := row.Metadata
		if row.Resource.Kind != "volume" || row.Resource.Name != name || row.target() != target || !target.validMount(name) ||
			(row.Type == CreateVolume && (row.Billable == nil || !*row.Billable)) ||
			meta.Target.InstanceScope.AccountID != scope.AccountID || !row.Verified || !row.DataBearing ||
			!row.RequiresConfirm || strings.TrimSpace(row.Reason) == "" || len(row.DependsOn) != 0 {
			return VolumeReview{}, errors.New("incomplete volume review evidence")
		}
		if meta.Component == "" {
			if len(doc.Actions) != 1 || row.ID != "volume:"+name {
				return VolumeReview{}, errors.New("inconsistent saved mount")
			}
			action := VolumeAction{ID: row.ID, ServiceName: name, Target: target, RequiresConfirm: true, DataBearing: true}
			switch {
			case row.Type == CreateVolume && meta.Operation == "serviceVolumeCreate" && meta.ExternalID == "" &&
				row.Reason == "Create a retained filesystem volume at the reviewed mount path.":
				action.Operation, action.Billable = CreateVolume, true
			case row.Type == UpdateVolume && meta.Operation == "serviceVolumeFinalize" && strings.TrimSpace(meta.ExternalID) != "" &&
				row.Billable == nil && row.Reason == "Finalize the acknowledged volume ID after fresh exact attachment observation; no provider write.":
				action.Operation, action.ExternalID = FinalizeVolume, meta.ExternalID
			default:
				return VolumeReview{}, errors.New("unsupported saved mount change")
			}
			plan.steps = []ComponentDecision{{ID: row.ID, Decision: VolumeDecision{action: action, observedID: meta.ExternalID}}}
			return plan.browserReview(scope)
		}
		// A staged no-op may omit its original observed identity. Never
		// reconstruct a prerequisite or its approval from a display label.
		if meta.Operation != "serviceVolumeComponentApply" || meta.ExternalID != "" || row.ID != "volume:"+name+":"+meta.Component {
			return VolumeReview{}, errors.New("unsupported saved volume component")
		}
		components = append(components, VolumeComponent{Key: meta.Component, Description: row.Reason,
			DependsOn: row.DependsOn, Operation: row.Type, Billable: row.Billable})
		bindings[meta.Component] = VolumeBinding{State: Unbound}
	}
	steps, err := volumeSteps(name, target, components, bindings)
	if err != nil {
		return VolumeReview{}, err
	}
	for _, step := range steps {
		action := step.action
		action.RequiresConfirm, action.DataBearing = true, true
		plan.steps = append(plan.steps, ComponentDecision{ID: action.ID, Decision: VolumeDecision{action: action}})
	}
	return plan.browserReview(scope)
}

func (p VolumePlan) browserReview(scope ReviewScope) (VolumeReview, error) {
	review, err := p.Review(scope)
	if err != nil {
		return VolumeReview{}, err
	}
	review.browser = true
	return review, nil
}

func (a savedVolumeAction) target() VolumeTarget {
	t := a.Metadata.Target
	return VolumeTarget{Provider: a.Resource.Provider, ProjectID: t.ProjectID, EnvironmentID: t.EnvironmentID,
		ServiceID: t.ServiceID, MountPath: t.MountPath}
}
