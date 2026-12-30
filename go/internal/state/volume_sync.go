package state

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"errors"
	"maps"
	"os"
	"reflect"
	"strings"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

// SyncCheckoutVolume reconciles recovery metadata only. No provider work,
// approval, Git publication or implicit project creation happens here.
// The writer must use the same immediate transactions as apply reservations.
func SyncCheckoutVolume(ctx context.Context, db *sql.DB, q CheckoutVolume) error {
	if db == nil {
		return errors.New("missing volume binding database")
	}
	return withVolumeCheckout(q, func(s *volumeSync) error {
		if err := s.prepare(ctx, db); err != nil || s.output == nil {
			return err
		}
		return s.export(ctx, db)
	})
}

func withVolumeCheckout(q CheckoutVolume, run func(*volumeSync) error) (err error) {
	dir, err := checkoutDirectory()
	if err != nil {
		return err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return errors.New("cannot open checkout for recovery")
	}
	defer func() { err = errors.Join(err, root.Close()) }()
	lock, err := root.Open(".")
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, lock.Close()) }()
	if err := lockCheckout(lock); err != nil {
		return err
	}
	return run(&volumeSync{dir: dir, root: root, folder: lock, scope: q, reader: NewReader()})
}

type volumeSync struct {
	dir                        string
	root                       *os.Root
	folder                     *os.File
	scope                      CheckoutVolume
	reader                     *Reader
	spec, base, before, output []byte
	pending                    syncRecord
	owner                      string
	original                   retainedMount
	originalSource             string
}

type syncRecord struct {
	project, environment, spec, bindings, source string
	revision                                     int64
	busy                                         bool
}

func (s *volumeSync) record(ctx context.Context, tx *sql.Tx) (syncRecord, error) {
	q := s.scope
	if _, err := writerProfile(ctx, tx); err != nil {
		return syncRecord{}, err
	}
	var record syncRecord
	var remote string
	err := tx.QueryRowContext(ctx, `
		SELECT p.id,e.id,p.git_remote_url,e.platform_bindings,s.revision,s.document,
		  CASE WHEN b.environment_id IS NULL THEN ''
		       WHEN typeof(b.source_commit)='text' AND b.source_commit<>'' THEN b.source_commit END,
		  EXISTS (SELECT 1 FROM runs WHERE project_id=p.id AND type='apply' AND status='running' AND (?='' OR id IS NOT ?))
		FROM projects p JOIN environments e ON e.project_id=p.id
		JOIN project_specs s ON s.project_id=p.id AND s.revision=(SELECT max(revision) FROM project_specs WHERE project_id=p.id)
		LEFT JOIN environment_binding_sources b ON b.environment_id=e.id
		WHERE p.name=? AND e.name=? AND typeof(e.platform_bindings)='text' AND typeof(s.document)='text'`,
		s.owner, s.owner, q.Project, q.Environment).Scan(&record.project, &record.environment, &remote,
		&record.bindings, &record.revision, &record.spec, &record.source, &record.busy)
	if err != nil || !matchesRepository(q.Repository, remote) {
		return syncRecord{}, errors.New("cannot confirm exclusive access to this recorded environment")
	}
	return record, nil
}

func (s *volumeSync) load(ctx context.Context, checkIndex bool) (*platform, error) {
	q := s.scope
	spec, before, err := readCheckoutFiles(ctx, s.dir)
	if err != nil {
		return nil, err
	}
	base, err := committedBindings(ctx, s.dir, q.Repository, q.Commit, spec, checkIndex)
	if err != nil {
		return nil, err
	}
	s.spec, s.base, s.before = spec, base, before
	file, err := s.reader.exportedPlatform(q, spec, base)
	if err != nil {
		return nil, err
	}
	s.original, err = q.retained(file)
	return file, err
}

func (s *volumeSync) localMount(record syncRecord, file *platform) (retainedMount, error) {
	q := s.scope
	var desired projectFile
	var p platform
	if decodeDocument([]byte(record.spec), &desired) != nil || !q.matchesSpec(desired) ||
		decodeDocument([]byte(record.bindings), &p) != nil {
		return retainedMount{}, errors.New("local volume scope no longer matches the checkout")
	}
	if !sameOtherBindings(p, *file) {
		return retainedMount{}, errors.New("other environment bindings differ from the checkout")
	}
	return q.retained(&p)
}

func (s *volumeSync) render(m retainedMount) ([]byte, error) {
	if s.original.equal(m) {
		return s.base, nil
	}
	if err := s.checkSyncMount(m); err != nil {
		return nil, err
	}
	parent := jsontext.Pointer("/environments").AppendToken(s.scope.Environment).AppendToken("platformBindings")
	// Private settings in SQLite do not count toward the checkout file limit.
	out, err := replaceVolumes(s.base, parent, s.scope.Service, m)
	if len(out) > 1<<20 {
		return nil, errors.New("oversized volume export")
	}
	return out, err
}

func (s *volumeSync) prepare(ctx context.Context, db *sql.DB) error {
	file, err := s.load(ctx, true)
	if err != nil {
		return err
	}
	q, saved, before, base := s.scope, s.original, s.before, s.base

	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := checkHistory(ctx, tx); err != nil {
		return err
	}
	record, err := s.record(ctx, tx)
	if err != nil {
		return err
	}
	if record.busy {
		return errors.New("another apply is using this project")
	}
	local, err := s.localMount(record, file)
	if err != nil {
		return err
	}
	merged := saved
	merged.Components = maps.Clone(saved.Components)
	if err := merged.mergeLocal(local); err != nil {
		return err
	}
	pending, exported := "export:pending:"+q.Commit, "export:"+q.Commit
	var output []byte
	if saved.equal(merged) {
		err = s.checkSyncMount(merged)
	} else {
		output, err = s.render(merged)
	}
	if err != nil {
		return err
	}
	if _, err := s.root.Lstat(stagedBindings); !errors.Is(err, os.ErrNotExist) && record.source != pending {
		return errors.New("unexpected staged checkout bindings")
	}
	if record.source != "" && record.source != q.Commit && record.source != pending && record.source != exported {
		prior := strings.TrimPrefix(record.source, "export:")
		if !bytes.Equal(before, base) || output != nil || !checkoutDescendsFrom(ctx, s.dir, prior, q.Commit) {
			return errors.New("recorded binding source differs from this checkout")
		}
		if local.equal(saved) {
			return nil
		}
		// Never hold the SQLite writer while asking for the published
		// revision. Reacquire the exact environment before importing.
		if err := tx.Rollback(); err != nil {
			return err
		}
		if err := s.checkAdvance(ctx, record, prior, local); err != nil {
			return err
		}
		tx, err = db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if now, err := s.record(ctx, tx); err != nil || now != record {
			return errors.New("recorded volume changed during publication check")
		}
	}
	if record.source == pending {
		// An interrupted apply can leave the previous checkpoint in
		// the checkout. Only SQLite supplies the next identity.
		if !local.equal(merged) || output == nil {
			return errors.New("pending volume export disagrees with the reviewed checkout")
		}
		if !bytes.Equal(before, base) && !bytes.Equal(before, output) && !s.previousExport(before, local) {
			return errors.New("unrecognized changes during a pending export")
		}
		s.pending, s.output = record, output
		return nil
	}
	if output == nil && record.source == exported && !local.equal(saved) {
		return errors.New("cannot replace an unresolved environment export")
	}
	after := record
	if !local.equal(merged) {
		raw, err := replaceVolumes([]byte(record.bindings), "", q.Service, merged)
		if err != nil {
			return err
		}
		after.bindings = string(raw)
		after.source = q.Commit
	}
	if output != nil {
		// A crash after rename leaves an exact, reproducible file. Never
		// bless another dirty file or use it to populate SQLite.
		if !bytes.Equal(before, base) && (!bytes.Equal(before, output) || record.source != exported || after != record) {
			return errors.New("unrecognized changes to checkout bindings")
		}
		if bytes.Equal(before, output) && record.source == exported {
			return nil
		}
		s.output = output
		after.source = pending
	} else if !bytes.Equal(before, base) {
		return errors.New("checkout bindings differ from the reviewed revision")
	}
	if record == after && s.output == nil {
		return nil
	}
	if err := s.store(ctx, tx, record, after); err != nil {
		return err
	}
	if err := s.checkFiles(ctx, before); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.pending = after
	return nil
}

// Use the shipping pending marker across the SQLite/file boundary. Keep
// the write lock through publication so a late result cannot replace a
// newer binding. A failed commit leaves the previous marker retryable.
func (s *volumeSync) export(ctx context.Context, db *sql.DB) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := s.publish(ctx, tx); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *volumeSync) publish(ctx context.Context, tx *sql.Tx) error {
	current, err := s.record(ctx, tx)
	if err != nil || current != s.pending || current.source != "export:pending:"+s.scope.Commit {
		return errors.New("volume binding changed before export")
	}
	if err := s.replaceFile(ctx); err != nil {
		return err
	}
	if err := s.folder.Sync(); err != nil {
		return err
	}
	after := current
	after.source = "export:" + s.scope.Commit
	if s.owner != "" && bytes.Equal(s.output, s.base) {
		// Restoring the original file after a refusal creates no new
		// publication evidence, even if the reviewed commit was stale.
		after.source = s.originalSource
	}
	if err := s.store(ctx, tx, current, after); err != nil {
		return err
	}
	if err := s.checkFiles(ctx, s.output); err != nil {
		return err
	}
	s.before, s.pending = s.output, after
	return nil
}

func (s *volumeSync) store(ctx context.Context, tx *sql.Tx, before, after syncRecord) error {
	if after.bindings != before.bindings {
		result, err := tx.ExecContext(ctx, `UPDATE environments SET platform_bindings=?, updated_at=?
			WHERE project_id=? AND id=? AND platform_bindings=?`, after.bindings, applyTime(), before.project, before.environment, before.bindings)
		if err != nil {
			return errors.New("cannot save recovered volume bindings")
		}
		if n, err := result.RowsAffected(); err != nil || n != 1 {
			return errors.New("lost volume binding update")
		}
	}
	// The existing SQLite trigger clears the source on a bindings edit.
	if after.source == "" {
		if _, err := tx.ExecContext(ctx, "DELETE FROM environment_binding_sources WHERE environment_id=? AND source_commit=?", before.environment, before.source); err != nil {
			return errors.New("cannot clear unattempted volume export")
		}
	} else if before.bindings != after.bindings || before.source != after.source {
		_, err := tx.ExecContext(ctx, `INSERT INTO environment_binding_sources(environment_id,source_commit) VALUES(?,?)
			ON CONFLICT(environment_id) DO UPDATE SET source_commit=excluded.source_commit`, before.environment, after.source)
		if err != nil {
			return errors.New("cannot save volume export source")
		}
	}
	got, err := s.record(ctx, tx)
	if err != nil || got != after {
		return errors.New("volume binding or source did not persist")
	}
	return nil
}

func (m retainedMount) equal(other retainedMount) bool {
	return m.Provider == other.Provider && m.Target == other.Target && m.Identity == other.Identity && maps.Equal(m.Components, other.Components)
}

// The source marker covers the entire environment. Require agreement on
// unrelated public fields, including opaque data, before changing it.
func sameOtherBindings(local, file platform) bool {
	a, err := otherBindings(local)
	b, fileErr := otherBindings(file)
	if err != nil || fileErr != nil {
		return false
	}
	omitPrivateBindings(a)
	return reflect.DeepEqual(a, b)
}

// Both objects already passed strict decoding. Preserve opaque numbers
// exactly while comparing the projection the TypeScript exporter writes.
func otherBindings(p platform) (map[string]any, error) {
	p.Other = maps.Clone(p.Other)
	delete(p.Other, "serviceVolumes")
	raw, err := jsonv2.Marshal(p)
	if err != nil {
		return nil, err
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	var fields map[string]any
	err = d.Decode(&fields)
	return fields, err
}

func omitPrivateBindings(value any) {
	switch v := value.(type) {
	case []any:
		for _, child := range v {
			omitPrivateBindings(child)
		}
	case map[string]any:
		for key, child := range v {
			omitPrivateBindings(child)
			obj, ok := child.(map[string]any)
			if !publicBindingKey(key) || ok && len(obj) == 0 {
				delete(v, key)
			}
		}
	}
}

func (s *volumeSync) checkSyncMount(m retainedMount) error {
	q := s.scope
	if err := s.reader.checkMountIdentity(q, m); err != nil || q.Components == nil {
		return err
	}
	return planner.ValidateVolumeComponents(q.Service, q.Target, q.Components, q.componentBindings(m))
}

func (r *Reader) checkMountIdentity(q CheckoutVolume, m retainedMount) error {
	if m.Identity.State == "" || m.Identity.State == "staged" && len(m.Components) == 0 {
		return errors.New("missing volume recovery evidence")
	}
	for _, id := range []string{q.Target.ProjectID, q.Target.EnvironmentID, q.Target.ServiceID} {
		if !r.SafeScope(id) {
			return errors.New("unsupported exported volume identity")
		}
	}
	if m.Identity.ID != "" && !r.SafeScope(m.Identity.ID) {
		return errors.New("unsupported exported disk identity")
	}
	if strings.TrimSpace(q.Target.MountPath) == "" || strings.ContainsAny(q.Target.MountPath, "\r\n") || r.token.MatchString(q.Target.MountPath) {
		return errors.New("unsupported volume mount path")
	}
	for key, c := range m.Components {
		if !r.label(key) || c.ID != "" && !r.SafeScope(c.ID) {
			return errors.New("unsupported exported component identity")
		}
	}
	return nil
}
