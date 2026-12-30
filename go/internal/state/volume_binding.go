package state

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"strings"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

// Keep the execution subset readable by parseServiceVolumeBindings.
// A saved browser review covers a single mount with only accountId in scope.
type volumeTarget struct {
	ProjectID     string `json:"projectId"`
	EnvironmentID string `json:"environmentId"`
	ServiceID     string `json:"serviceId"`
	MountPath     string `json:"mountPath"`
	InstanceScope struct {
		AccountID string `json:"accountId"`
	} `json:"instanceScope"`
}

type volumeIdentity struct {
	State planner.BindingState `json:"state"`
	ID    string               `json:"externalId,omitempty"`
}

type retainedMount struct {
	Provider   string                    `json:"provider"`
	Target     volumeTarget              `json:"target"`
	Identity   volumeIdentity            `json:",embed"`
	Components map[string]volumeIdentity `json:"components,omitzero"`
}

type volumeMount struct {
	name           string
	platform       extraFields
	binding        retainedMount
	document, spec string
}

func resolvedVolume(t planner.VolumeTarget, account string) volumeTarget {
	target := volumeTarget{ProjectID: t.ProjectID, EnvironmentID: t.EnvironmentID, ServiceID: t.ServiceID, MountPath: t.MountPath}
	target.InstanceScope.AccountID = account
	return target
}

func (p *platform) matchesVolume(name string, t planner.VolumeTarget) bool {
	var projectID, environmentID string
	return p.hasServiceID(name) && p.Services[name].ID == t.ServiceID && p.Provider == t.Provider &&
		decodeDocument(p.Other["projectId"], &projectID) == nil && t.ProjectID == projectID &&
		decodeDocument(p.Other["environmentId"], &environmentID) == nil && t.EnvironmentID == environmentID
}

func (env environmentInput) wantsVolume(name string, t planner.VolumeTarget) bool {
	var desired struct {
		MountPath string `json:"mountPath"`
	}
	return env.Hosting.Provider == t.Provider && decodeDocument(env.Services[name].Other["volume"], &desired) == nil &&
		t.MountPath == desired.MountPath
}

func (c ApplyClaim) readMount(ctx context.Context, action planner.VolumeAction) (*volumeMount, error) {
	if c.checkout != nil {
		return c.checkoutMount(ctx, action)
	}
	if err := requireLocalVolumeWriter(); err != nil {
		return nil, err
	}
	m := &volumeMount{name: action.ServiceName}
	var name string
	err := c.db.QueryRowContext(ctx, `
		SELECT e.name, e.platform_bindings, s.document FROM environments e
		JOIN projects p ON p.id = e.project_id AND p.git_remote_url IS NULL
		JOIN project_specs s ON s.project_id = e.project_id AND s.revision = ?
		WHERE e.project_id = ? AND e.id = ? AND typeof(e.platform_bindings) = 'text'
		AND NOT EXISTS (SELECT 1 FROM environment_binding_sources WHERE environment_id = e.id)`,
		c.scope.SpecRevision, c.scope.ProjectID, c.scope.EnvironmentID).Scan(&name, &m.document, &m.spec)
	if err != nil {
		return nil, errors.New("missing local environment or unsupported repository export")
	}
	var spec projectFile
	var platform platform
	if decodeDocument([]byte(m.spec), &spec) != nil || spec.Other["gitRemoteUrl"] != nil || decodeDocument([]byte(m.document), &platform) != nil ||
		json.Unmarshal([]byte(m.document), &m.platform) != nil || m.platform["projectState"] != nil {
		return nil, errors.New("unsupported volume environment")
	}
	t := action.Target
	account := c.scope.AccountID
	if !spec.Environments[name].wantsVolume(m.name, t) || !platform.matchesVolume(m.name, t) ||
		len(account) > 8192 || strings.ContainsAny(account, "\r\n") || strings.Contains(account, "://") {
		return nil, errors.New("volume target no longer matches the environment")
	}
	return c.reviewedMount(m, action)
}

func (c ApplyClaim) reviewedMount(m *volumeMount, action planner.VolumeAction) (*volumeMount, error) {
	t := action.Target
	m.binding.Provider = t.Provider
	m.binding.Target = resolvedVolume(t, c.scope.AccountID)
	var retained map[string]retainedMount
	if raw := m.platform["serviceVolumes"]; raw != nil && decodeDocument(raw, &retained) != nil {
		return nil, errors.New("unreadable retained volumes")
	}
	expected := c.expectedComponents()
	if len(retained) == 0 && len(expected) == 0 && action.Operation != planner.FinalizeVolume {
		return m, nil
	}
	prev := retained[m.name]
	if len(retained) != 1 || prev.Provider != t.Provider || prev.Target != m.binding.Target {
		return nil, errors.New("missing or changed retained mount")
	}
	if t.Component != "" {
		if prev.Identity != (volumeIdentity{State: "staged"}) || prev.Components == nil || !maps.Equal(prev.Components, expected) {
			return nil, errors.New("retained components do not match the reviewed mount")
		}
	} else if action.Operation != planner.FinalizeVolume || prev.Components != nil ||
		prev.Identity != (volumeIdentity{planner.Identified, action.ExternalID}) {
		return nil, errors.New("missing exact acknowledged volume")
	}
	m.binding = prev
	return m, nil
}

// A fresh checkout can have recovery evidence before SQLite records its
// source. A local-only writer cannot keep that export in sync.
func requireLocalVolumeWriter() error {
	dir, err := workingDirectory()
	if err != nil {
		return err
	}
	for {
		export, err := findCheckout(dir)
		if err != nil || export == "" {
			return err
		}
		// Sparse checkouts can hide the entire export. An empty .git
		// directory has no history, but cannot hide a parent repository.
		root := filepath.Dir(export)
		entries, gitErr := os.ReadDir(filepath.Join(root, ".git"))
		if _, err := os.Lstat(export); !errors.Is(err, fs.ErrNotExist) || gitErr != nil || len(entries) != 0 {
			return errors.New("local volume writer cannot update a repository checkout")
		}
		dir = filepath.Dir(root)
		if dir == root {
			return nil
		}
	}
}

// An unresolved create, an omitted component or an unexpected identity
// must never be interpreted as a new, unbound component.
func (c ApplyClaim) expectedComponents() map[string]volumeIdentity {
	expected := make(map[string]volumeIdentity)
	for _, a := range c.bound {
		expected[a.Target.Component] = volumeIdentity{planner.Bound, a.ExternalID}
	}
	for _, change := range c.remaining {
		a, _ := change.Decision.Action()
		if a.Target.Component != "" && a.Operation == planner.FinalizeVolume {
			expected[a.Target.Component] = volumeIdentity{planner.Identified, a.ExternalID}
		}
	}
	return expected
}

type bindingEdit struct {
	before, after, spec string
	concurrentEdit      bool
	publish             bool
}

// Only advance the in-memory document along a single execution path.
// On a failed transaction the caller discards this mount and stops.
func (m *volumeMount) advance(component string, state planner.BindingState, id string) (*bindingEdit, error) {
	identity := volumeIdentity{state, id}
	if component == "" {
		m.binding.Identity = identity
	} else {
		if m.binding.Components == nil {
			m.binding.Identity.State = "staged"
			m.binding.Components = make(map[string]volumeIdentity)
		}
		m.binding.Components[component] = identity
	}
	raw, err := json.Marshal(map[string]retainedMount{m.name: m.binding})
	if err != nil {
		return nil, errors.New("cannot encode volume identity")
	}
	m.platform["serviceVolumes"] = jsontext.Value(raw)
	after, err := json.Marshal(m.platform)
	if err != nil {
		return nil, errors.New("cannot encode environment bindings")
	}
	edit := &bindingEdit{before: m.document, after: string(after), spec: m.spec}
	m.document = edit.after
	return edit, nil
}

// A refusal or acknowledgement settles an existing intent. Another writer
// may have changed unrelated fields during dispatch. Preserve both changes
// only if the complete volume intent still belongs to this attempt.
func (e *bindingEdit) settleIntent(ctx context.Context, tx *sql.Tx, scope planner.ReviewScope) error {
	var current string
	if err := tx.QueryRowContext(ctx, "SELECT platform_bindings FROM environments WHERE project_id = ? AND id = ?",
		scope.ProjectID, scope.EnvironmentID).Scan(&current); err != nil {
		return errors.New("cannot check volume intent")
	}
	if current == e.before {
		return nil
	}
	var before, after, latest extraFields
	if json.Unmarshal([]byte(e.before), &before) != nil || json.Unmarshal([]byte(e.after), &after) != nil ||
		json.Unmarshal([]byte(current), &latest) != nil || latest["projectState"] != nil {
		return errors.New("cannot reconcile changed environment bindings")
	}
	expected, stored := before["serviceVolumes"], latest["serviceVolumes"]
	if expected.Canonicalize() != nil || stored.Canonicalize() != nil || !bytes.Equal(expected, stored) {
		return errors.New("retained volume intent changed")
	}
	if volumes, ok := after["serviceVolumes"]; ok {
		latest["serviceVolumes"] = volumes
	} else {
		delete(latest, "serviceVolumes")
	}
	raw, err := json.Marshal(latest)
	if err != nil {
		return errors.New("cannot preserve concurrent environment changes")
	}
	e.before, e.after, e.concurrentEdit = current, string(raw), true
	return nil
}

func (e *bindingEdit) store(ctx context.Context, tx *sql.Tx, scope planner.ReviewScope) error {
	if e.spec != "" {
		if err := requireLocalVolumeWriter(); err != nil {
			return err
		}
	}
	if e.before != e.after {
		result, err := tx.ExecContext(ctx, `
			UPDATE environments SET platform_bindings = ?, updated_at = ?
			WHERE project_id = ? AND id = ? AND platform_bindings = ?
			AND NOT EXISTS (SELECT 1 FROM environment_binding_sources WHERE environment_id = environments.id)`,
			e.after, applyTime(), scope.ProjectID, scope.EnvironmentID, e.before)
		if err != nil {
			return errors.New("cannot save volume binding")
		}
		if n, err := result.RowsAffected(); err != nil || n != 1 {
			return errors.New("environment bindings changed")
		}
	}
	var stored bool
	err := tx.QueryRowContext(ctx, `
		SELECT EXISTS(SELECT 1 FROM environments e
			WHERE e.project_id = ? AND e.id = ? AND e.platform_bindings = ?
			AND NOT EXISTS (SELECT 1 FROM environment_binding_sources WHERE environment_id = e.id)
			AND (? = '' OR EXISTS (SELECT 1 FROM project_specs s JOIN projects p ON p.id = s.project_id
				WHERE s.project_id = e.project_id AND p.git_remote_url IS NULL AND s.revision = ? AND s.document = ?)))`,
		scope.ProjectID, scope.EnvironmentID, e.after, e.spec, scope.SpecRevision, e.spec).Scan(&stored)
	if err != nil || !stored {
		return errors.New("volume binding or desired state changed")
	}
	return nil
}
