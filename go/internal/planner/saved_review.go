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
	DataBearing     *bool           `json:"dataBearing"`
	RequiresConfirm *bool           `json:"requiresConfirm"`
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
	addKey := componentKeys()
	verified := make(map[string]bool)
	name := doc.Actions[0].Resource.Name
	target := doc.Actions[0].target()
	for _, row := range doc.Actions {
		meta := row.Metadata
		if row.Resource.Kind != "volume" || row.Resource.Name != name || row.target() != target || !target.validMount(name) ||
			(row.Type == CreateVolume && (row.Billable == nil || !*row.Billable)) ||
			meta.Target.InstanceScope.AccountID != scope.AccountID || !row.Verified || strings.TrimSpace(row.Reason) == "" {
			return VolumeReview{}, errors.New("incomplete volume review evidence")
		}
		if row.Type != NoopVolume && (row.DataBearing == nil || !*row.DataBearing || row.RequiresConfirm == nil || !*row.RequiresConfirm) {
			return VolumeReview{}, errors.New("missing volume confirmation requirement")
		}
		if meta.Component == "" {
			if len(doc.Actions) != 1 || row.ID != "volume:"+name || len(row.DependsOn) != 0 {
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
		if !addKey(meta.Component) || row.ID != "volume:"+name+":"+meta.Component || row.DependsOn == nil {
			return VolumeReview{}, errors.New("invalid saved component identity or dependencies")
		}
		// Native edges are full action IDs. A proposed change, even a
		// finalization, cannot satisfy a dependency in this review.
		seen := make(map[string]bool)
		for _, id := range row.DependsOn {
			if !verified[id] || seen[id] {
				return VolumeReview{}, errors.New("unverified or duplicate volume prerequisite")
			}
			seen[id] = true
		}
		action, err := row.component(target)
		if err != nil {
			return VolumeReview{}, err
		}
		verified[row.ID] = action.Operation == NoopVolume
		plan.steps = append(plan.steps, ComponentDecision{ID: row.ID, DependsOn: row.DependsOn,
			Decision: VolumeDecision{action: action, observedID: action.ExternalID}})
	}
	return plan.browserReview(scope)
}

func (a savedVolumeAction) component(target VolumeTarget) (VolumeAction, error) {
	meta := a.Metadata
	target.Component = meta.Component
	action := VolumeAction{ID: a.ID, ServiceName: a.Resource.Name, Description: a.Reason,
		Target: target, Operation: a.Type, ExternalID: meta.ExternalID}
	if a.Type == NoopVolume {
		// Shared prerequisites omit their observed ID. Never infer an owned
		// identity or permission to proceed from a display label.
		if meta.Operation != "serviceVolumeComponentApply" || strings.TrimSpace(meta.ExternalID) == "" ||
			a.Reason != boundComponent || a.Billable != nil || a.DataBearing != nil || a.RequiresConfirm != nil {
			return VolumeAction{}, errors.New("unsupported volume prerequisite")
		}
		return action, nil
	}
	if a.Billable == nil || (a.Type != CreateVolume && a.Type != UpdateVolume) {
		return VolumeAction{}, errors.New("unsupported component operation or pricing")
	}
	action.RequiresConfirm, action.DataBearing, action.Billable = true, true, *a.Billable
	switch {
	case meta.Operation == "serviceVolumeComponentApply" && meta.ExternalID == "":
		return action, nil
	case meta.Operation == "serviceVolumeComponentFinalize" && a.Type == UpdateVolume &&
		strings.TrimSpace(meta.ExternalID) != "" && a.Reason == finalizeComponent:
		action.Operation = FinalizeVolume
		return action, nil
	default:
		return VolumeAction{}, errors.New("unsupported saved volume component")
	}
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
