package state

import (
	"bytes"
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"os"
)

// Sync is bounded by the checkout file limit. Saving an acknowledged ID
// in SQLite must still work when private local settings exceed that limit.
func (s *volumeSync) replaceVolumes(raw []byte, parent jsontext.Pointer, m retainedMount) ([]byte, error) {
	out, err := patchVolumes(raw, parent, s.scope.Service, m)
	if len(out) > 1<<20 {
		return nil, errors.New("oversized volume export")
	}
	return out, err
}

// Patch only the verified serviceVolumes object. The rest of each document
// stays byte-for-byte local to its own store, including unknown plugin fields.
func patchVolumes(raw []byte, parent jsontext.Pointer, name string, m retainedMount) ([]byte, error) {
	opts := []json.Options{json.Deterministic(true)}
	if parent != "" {
		opts = append(opts, jsontext.WithIndent("  "), jsontext.WithIndentPrefix("        "))
	}
	data, err := json.Marshal(map[string]retainedMount{name: m}, opts...)
	if err != nil {
		return nil, errors.New("cannot encode volume recovery metadata")
	}
	path := parent.AppendToken("serviceVolumes")
	dec := jsontext.NewDecoder(bytes.NewReader(raw))
	var insert, start, end int64
	for dec.PeekKind() != 0 {
		token, err := dec.ReadToken()
		if err != nil {
			return nil, errors.New("cannot locate volume recovery metadata")
		}
		if token.Kind() == '{' && dec.StackPointer() == parent {
			insert = dec.InputOffset()
		}
		if token.Kind() == '"' && dec.StackPointer() == path {
			value, err := dec.ReadValue()
			if err != nil || value.Kind() != '{' {
				return nil, errors.New("invalid volume recovery object")
			}
			end = dec.InputOffset()
			start = end - int64(len(value))
			break
		}
	}
	if start == 0 {
		// A validated platform always has a provider and service identity.
		if insert == 0 {
			return nil, errors.New("missing platform binding object")
		}
		start, end = insert, insert
		data = append(append([]byte(`"serviceVolumes":`), data...), ',')
	}
	out := append(bytes.Clone(raw[:start]), data...)
	out = append(out, raw[end:]...)
	if !jsontext.Value(out).IsValid() {
		return nil, errors.New("invalid volume bindings")
	}
	return out, nil
}

func (s *volumeSync) checkFiles(ctx context.Context, want []byte) error {
	dir, err := checkoutDirectory()
	if err != nil || dir != s.dir {
		return errors.New("checkout changed during synchronization")
	}
	opened, err := s.root.Stat(".")
	if err != nil {
		return err
	}
	info, err := os.Lstat(dir)
	if err != nil || !os.SameFile(opened, info) {
		return errors.New("export directory changed")
	}
	base, err := committedBindings(ctx, dir, s.scope.Repository, s.scope.Commit, s.spec, true)
	if err != nil || !bytes.Equal(base, s.base) {
		return errors.New("checkout revision changed during synchronization")
	}
	spec, actual, err := readCheckoutFiles(ctx, dir)
	if err != nil || !bytes.Equal(s.spec, spec) || !bytes.Equal(want, actual) {
		return errors.New("checkout changed during volume synchronization")
	}
	return ctx.Err()
}

// After an interrupted exchange this name holds the displaced file.
// A retry must account for it before clearing the pending source.
const stagedBindings = ".bindings-sync"

func (s *volumeSync) matchesFile(name string, want []byte) bool {
	info, err := s.root.Lstat(name)
	if err != nil || !info.Mode().IsRegular() || info.Size() != int64(len(want)) {
		return false
	}
	data, err := copyPart(s.root, name, info, info.Size())
	if err != nil || !bytes.Equal(data, want) {
		return false
	}
	after, err := s.root.Lstat(name)
	return err == nil && unchanged(info, after)
}

func (s *volumeSync) replaceFile(ctx context.Context) error {
	if bytes.Equal(s.before, s.output) {
		if _, err := s.root.Lstat(stagedBindings); errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if !s.matchesFile(stagedBindings, s.base) && !s.displacedCheckpoint() {
			return errors.New("unverified displaced bindings in .bindings-sync")
		}
		return s.root.Remove(stagedBindings)
	}
	file, err := s.root.OpenFile(stagedBindings, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err == nil {
		_, err = file.Write(s.output)
		if err == nil {
			err = file.Sync()
		}
		if err = errors.Join(err, file.Close()); err != nil {
			return errors.Join(err, s.root.Remove(stagedBindings))
		}
	} else if !errors.Is(err, os.ErrExist) {
		return errors.New("cannot stage volume export")
	}
	if err := s.checkFiles(ctx, s.before); err != nil {
		return err
	}
	return s.install()
}

// A plain rename could silently destroy an edit saved after checkFiles.
// Exchange both names and check the actual displaced bytes before disposal.
func (s *volumeSync) install() error {
	if !s.matchesFile(stagedBindings, s.output) {
		return errors.New("staged volume export changed")
	}
	if err := exchangeBindings(s.folder); err != nil {
		return errors.New("cannot exchange volume export")
	}
	if !s.matchesFile(stagedBindings, s.before) {
		if s.matchesFile("bindings.json", s.output) {
			if err := exchangeBindings(s.folder); err == nil {
				return errors.New("concurrent change to checkout bindings")
			}
		}
		return errors.New("concurrent change preserved in .bindings-sync")
	}
	return s.root.Remove(stagedBindings)
}
