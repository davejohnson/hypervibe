package state

import (
	"context"
	"database/sql"
	"errors"
	"maps"
	"strings"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

// CheckoutVolume is resolved independently of the files being recovered.
// Environment is the stable spec key. A nil component list selects one disk.
type CheckoutVolume struct {
	Repository, Commit                       string
	Project, Environment, Service, AccountID string
	Target                                   planner.VolumeTarget
	Components                               []planner.VolumeComponent
}

// PlanCheckoutVolume is a read-only recovery preview. Neither the checkout
// nor a local record grants permission to adopt a disk or dispatch a write.
func (r *Reader) PlanCheckoutVolume(ctx context.Context, q CheckoutVolume, observe planner.ObserveVolume) (planner.VolumePlan, error) {
	if !r.SafeScope(q.AccountID) || !r.label(q.Service) || !r.label(q.Environment) || q.Target.Component != "" || observe == nil {
		return planner.VolumePlan{}, errors.New("missing resolved volume scope")
	}
	saved, err := r.checkoutMount(ctx, q)
	if err != nil {
		return planner.VolumePlan{}, err
	}
	var plan planner.VolumePlan
	if q.Components == nil {
		plan = planner.PlanVolume(ctx, q.Service, q.Target, saved.Identity.binding(q.Target), observe)
	} else {
		bindings := make(map[string]planner.VolumeBinding)
		for key, identity := range saved.Components {
			target := q.Target
			target.Component = key
			bindings[key] = identity.binding(target)
		}
		for _, c := range q.Components {
			if _, ok := bindings[c.Key]; !ok {
				bindings[c.Key] = planner.VolumeBinding{State: planner.Unbound}
			}
		}
		plan, err = planner.PlanVolumeComponents(ctx, q.Service, q.Target, q.Components, bindings, observe)
		if err != nil {
			return planner.VolumePlan{}, err
		}
	}
	if err := ctx.Err(); err != nil {
		return planner.VolumePlan{}, err
	}
	// A provider read can outlast a checkout switch or a local recovery.
	current, err := r.checkoutMount(ctx, q)
	if err != nil || current.Identity != saved.Identity || !maps.Equal(current.Components, saved.Components) {
		return planner.VolumePlan{}, errors.New("volume evidence changed during observation")
	}
	return plan, nil
}

func (v volumeIdentity) binding(t planner.VolumeTarget) planner.VolumeBinding {
	return planner.VolumeBinding{Target: t, State: v.State, ExternalID: v.ID}
}

func (r *Reader) checkoutMount(ctx context.Context, q CheckoutVolume) (retainedMount, error) {
	dir, err := checkoutDirectory()
	if err != nil {
		return retainedMount{}, err
	}
	specRaw, bindingsRaw, err := readCheckoutFiles(ctx, dir)
	if err != nil {
		return retainedMount{}, err
	}
	if err := pinnedCheckout(ctx, dir, q.Repository, q.Commit, specRaw, bindingsRaw); err != nil {
		return retainedMount{}, err
	}
	spec, bindings, err := r.decodeProject(q.Project, specRaw, bindingsRaw)
	if err != nil {
		return retainedMount{}, err
	}
	if _, err := r.summarize(spec, bindings); err != nil {
		return retainedMount{}, err
	}
	if raw := spec.Other["gitRemoteUrl"]; raw != nil {
		var url string
		if decodeDocument(raw, &url) != nil || !matchesRepository(q.Repository, url) {
			return retainedMount{}, errors.New("project repository mismatch")
		}
	}
	if spec.OwnerState != nil || !spec.Environments[q.Environment].wantsVolume(q.Service, q.Target) {
		return retainedMount{}, errors.New("checkout does not declare the resolved mount")
	}
	saved, err := q.retained(bindings.Environments[q.Environment].Platform)
	if err != nil {
		return retainedMount{}, err
	}
	err = r.withSnapshot(ctx, func(db *sql.DB) error {
		var remote string
		var recorded bool
		var raw sql.NullString
		err := db.QueryRowContext(ctx, `
			SELECT p.git_remote_url, e.project_id IS NOT NULL,
				CASE WHEN typeof(e.platform_bindings) = 'text' THEN e.platform_bindings END
			FROM projects p
			LEFT JOIN environments e ON e.project_id=p.id AND e.name=?
			WHERE p.name=?`, q.Environment, q.Project).Scan(&remote, &recorded, &raw)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil || !matchesRepository(q.Repository, remote) {
			return errors.New("cannot confirm local project owner")
		}
		if !recorded {
			return nil
		}
		var p platform
		if !raw.Valid || decodeDocument([]byte(raw.String), &p) != nil {
			return errors.New("invalid local environment")
		}
		local, err := q.retained(&p)
		if err != nil {
			return err
		}
		return saved.mergeLocal(local)
	})
	if err != nil {
		return retainedMount{}, errors.New("cannot reconcile local volume recovery evidence")
	}
	if saved.Identity.State == "" || saved.Identity.State == "staged" && len(saved.Components) == 0 {
		return retainedMount{}, errors.New("missing retained volume evidence")
	}
	return saved, nil
}

func (q CheckoutVolume) retained(p *platform) (retainedMount, error) {
	if !p.matchesVolume(q.Service, q.Target) || p.Other["projectState"] != nil {
		return retainedMount{}, errors.New("volume service identity mismatch")
	}
	var volumes map[string]retainedMount
	if raw := p.Other["serviceVolumes"]; raw != nil && decodeDocument(raw, &volumes) != nil {
		return retainedMount{}, errors.New("invalid retained volume bindings")
	}
	if len(volumes) == 0 {
		return retainedMount{}, nil
	}
	m := volumes[q.Service]
	if len(volumes) != 1 || m.Provider != q.Target.Provider || m.Target != resolvedVolume(q.Target, q.AccountID) {
		return retainedMount{}, errors.New("retained volume target mismatch")
	}
	if q.Components == nil {
		if m.Components != nil || !m.Identity.valid() {
			return retainedMount{}, errors.New("invalid retained disk")
		}
	} else {
		if m.Components == nil || m.Identity != (volumeIdentity{State: "staged"}) {
			return retainedMount{}, errors.New("invalid staged mount")
		}
		for _, v := range m.Components {
			if !v.valid() {
				return retainedMount{}, errors.New("invalid retained component")
			}
		}
	}
	return m, nil
}

func (v volumeIdentity) valid() bool {
	switch v.State {
	case planner.Creating:
		return v.ID == ""
	case planner.Identified, planner.Bound:
		return strings.TrimSpace(v.ID) != ""
	default:
		return false
	}
}

// Match the TypeScript retention order per component. Missing entries
// cannot erase ownership and even an older ID must agree with a newer one.
func (m *retainedMount) mergeLocal(local retainedMount) error {
	if local.Identity.State == "" {
		return nil
	}
	if m.Identity.State == "" {
		*m = local
		return nil
	}
	if m.Components == nil {
		return m.Identity.mergeLocal(local.Identity)
	}
	for key, v := range local.Components {
		current := m.Components[key]
		if err := current.mergeLocal(v); err != nil {
			return err
		}
		m.Components[key] = current
	}
	return nil
}

func (v *volumeIdentity) mergeLocal(local volumeIdentity) error {
	// A pin proves file contents, not that a published ID came from this
	// computer's interrupted write. Never resolve that ambiguity by rank.
	if local.State == planner.Creating && v.ID != "" {
		return errors.New("unresolved local volume write")
	}
	if local.ID != "" && v.ID != "" && v.ID != local.ID {
		return errors.New("conflicting retained volume identities")
	}
	if v.State == "" || v.State == planner.Creating || local.State == planner.Bound {
		*v = local
	}
	return nil
}
