package state

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json/v2"
	"errors"
	"os"
	"slices"
	"strings"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

// ExecuteCheckout requires a separately resolved pin and an existing browser
// claim. Hold the same directory lock as offline sync through all callbacks.
func (c ApplyClaim) ExecuteCheckout(ctx context.Context, driver VolumeDriver, q CheckoutVolume) error {
	if c.db == nil || len(c.remaining) == 0 {
		return errors.New("missing volume apply claim")
	}
	q.Components = slices.Clone(q.Components)
	for i, v := range q.Components {
		q.Components[i].DependsOn = slices.Clone(v.DependsOn)
		if v.Billable != nil {
			q.Components[i].Billable = new(*v.Billable)
		}
	}
	err := withVolumeCheckout(q, func(s *volumeSync) error {
		s.owner = c.id
		c.checkout = s
		return c.Execute(ctx, driver)
	})
	if err != nil && c.checkout == nil {
		return c.stop(ctx, err)
	}
	return err
}

func (c ApplyClaim) checkoutMount(ctx context.Context, action planner.VolumeAction) (*volumeMount, error) {
	s := c.checkout
	q := s.scope
	target := action.Target
	target.Component = ""
	if q.Target != target || q.AccountID != c.scope.AccountID || q.Service != action.ServiceName ||
		(q.Components == nil) != (action.Target.Component == "") {
		return nil, errors.New("checkout does not match the approved volume")
	}
	file, err := s.load(ctx)
	if err != nil {
		return nil, err
	}
	if _, err := s.root.Lstat(stagedBindings); !errors.Is(err, os.ErrNotExist) || !bytes.Equal(s.before, s.base) {
		return nil, errors.New("checkout needs reconciliation before apply")
	}
	tx, err := c.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	record, err := s.record(ctx, tx)
	if err != nil || record.busy || record.project != c.scope.ProjectID || record.environment != c.scope.EnvironmentID || record.revision != c.scope.SpecRevision {
		return nil, errors.New("checkout does not belong to the reviewed environment")
	}
	if record.source != "" && record.source != q.Commit && record.source != "export:"+q.Commit && !checkoutDescendsFrom(ctx, s.dir, strings.TrimPrefix(record.source, "export:"), q.Commit) {
		return nil, errors.New("checkout binding source requires reconciliation")
	}
	local, err := s.localMount(record, file)
	if err != nil || !local.equal(s.original) {
		return nil, errors.New("synchronize volume bindings before applying")
	}
	if local.Identity.State != "" {
		if err := NewReader().checkMountIdentity(q, local); err != nil {
			return nil, err
		}
	}
	if q.Components != nil {
		if err := c.approved.CheckComponents(q.Service, q.Target, q.Components, q.componentBindings(local)); err != nil {
			return nil, err
		}
	}
	m := &volumeMount{name: q.Service, document: record.bindings, spec: record.spec}
	if json.Unmarshal([]byte(record.bindings), &m.platform) != nil {
		return nil, errors.New("invalid volume environment")
	}
	s.pending = record
	s.originalSource = record.source
	return c.reviewedMount(m, action)
}

// Publication can take long enough for another worker to recover the run.
// The lookup must not hold SQLite open or grant authority to a lost owner.
func (c ApplyClaim) checkDispatch(ctx context.Context) error {
	s := c.checkout
	if err := s.scope.checkPublished(ctx); err != nil {
		return err
	}
	if err := s.checkFiles(ctx, s.before); err != nil {
		return err
	}
	tx, err := c.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	current, err := s.record(ctx, tx)
	if err != nil || current != s.pending {
		return errors.New("volume changed during publication check")
	}
	receipts, err := json.Marshal(c.receipts)
	if err != nil {
		return err
	}
	if err := c.verifyStored(ctx, tx, applyUpdate{status: "running", after: string(receipts)}); err != nil {
		return err
	}
	plan, err := savedVolumePlan(ctx, tx, c.scope)
	if err != nil {
		return err
	}
	return recheckConsent(ctx, tx, c.scope, plan)
}

// The run owner and receipt prefix are checked by applyAttempt.store in this
// transaction. Save the pending source with the identity. Only a subsequent
// transaction may certify the file and release the next effect.
func (s *volumeSync) checkpoint(ctx context.Context, tx *sql.Tx, edit *bindingEdit) error {
	if edit.publish {
		if s.output == nil {
			if err := s.prepareOutput(s.pending.bindings); err != nil {
				return err
			}
		}
		return s.publish(ctx, tx)
	}
	current, err := s.record(ctx, tx)
	if err != nil {
		return err
	}
	expected := s.pending
	// Settle a dispatched intent even after a spec or unrelated field
	// changed. Never continue the review from a changed document.
	if edit.spec == "" {
		// An independent apply may have started in another environment.
		// Permit the owned SQLite result only, never a competing export.
		expected.spec, expected.revision, expected.busy = current.spec, current.revision, current.busy
		if edit.concurrentEdit {
			expected.bindings = edit.before
			// The SQLite invalidation trigger clears the previous source
			// on a local edit. settleIntent has checked the complete intent.
			if current.source == "" || current.source == "export:pending:"+s.scope.Commit {
				expected.source = current.source
			}
		}
	}
	if current != expected || current.bindings != edit.before {
		return errors.New("volume binding changed during checkout execution")
	}
	if edit.spec != "" {
		if err := s.checkFiles(ctx, s.before); err != nil {
			return err
		}
	}
	if edit.after == edit.before {
		return nil
	}
	// An unexportable intent must never look like an attempted write.
	// After dispatch the ID must survive even if encoding the file fails.
	s.output = nil
	if edit.spec != "" {
		if err := s.prepareOutput(edit.after); err != nil {
			return err
		}
	}
	after := current
	after.bindings = edit.after
	after.source = "export:pending:" + s.scope.Commit
	if err := s.store(ctx, tx, current, after); err != nil {
		return err
	}
	s.pending.bindings, s.pending.source = after.bindings, after.source
	return nil
}

func (s *volumeSync) prepareOutput(bindings string) error {
	var p platform
	if decodeDocument([]byte(bindings), &p) != nil {
		return errors.New("invalid stored volume environment")
	}
	m, err := s.scope.retained(&p)
	if err != nil {
		return err
	}
	s.output, err = s.render(m)
	return err
}

// previousExport accepts exactly one identity transition, and only when
// every byte is reproducible from the pinned file and that earlier mount.
func (s *volumeSync) previousExport(raw []byte, next retainedMount) bool {
	file, err := NewReader().exportedPlatform(s.scope, s.spec, raw)
	if err != nil {
		return false
	}
	prev, err := s.scope.retained(file)
	if err != nil {
		return false
	}
	canonical, err := s.render(prev)
	if err != nil || !bytes.Equal(raw, canonical) {
		return false
	}
	if s.scope.Components == nil {
		return prev.Identity.precedes(next.Identity)
	}
	changes := 0
	for key, old := range prev.Components {
		if current := next.Components[key]; current != old {
			if !old.precedes(current) {
				return false
			}
			changes++
		}
	}
	for key, current := range next.Components {
		if _, ok := prev.Components[key]; !ok {
			if current.State != planner.Creating {
				return false
			}
			changes++
		}
	}
	return changes == 1
}

func (id volumeIdentity) precedes(next volumeIdentity) bool {
	// A pending source alone cannot prove that a driver refused a write.
	return id.State == planner.Creating && next.State == planner.Identified ||
		id.State == planner.Identified && next.State == planner.Bound && next.ID == id.ID
}

func (s *volumeSync) displacedCheckpoint() bool {
	info, err := s.root.Lstat(stagedBindings)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > 1<<20 {
		return false
	}
	raw, err := copyPart(s.root, stagedBindings, info, info.Size())
	if err != nil {
		return false
	}
	var p platform
	if decodeDocument([]byte(s.pending.bindings), &p) != nil {
		return false
	}
	next, err := s.scope.retained(&p)
	return err == nil && s.previousExport(raw, next) && s.matchesFile(stagedBindings, raw)
}
