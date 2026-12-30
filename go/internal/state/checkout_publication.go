package state

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"time"
)

func (q CheckoutVolume) checkPublished(ctx context.Context) error {
	if q.PublishedHead == nil {
		return errors.New("missing published repository revision reader")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	head, err := q.PublishedHead(ctx, q.Repository)
	if err != nil || ctx.Err() != nil || head != q.Commit {
		return errors.New("cannot confirm the reviewed revision is still published")
	}
	return nil
}

// Imported bindings must still match their recorded source. A local
// export must have appeared as a change after its base commit, as in
// the shipping bindingSourceAdvances check. A pending export has no
// usable base and never passes checkoutDescendsFrom.
func (s *volumeSync) checkAdvance(ctx context.Context, record syncRecord, base string, local retainedMount) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var p platform
	if decodeDocument([]byte(record.bindings), &p) != nil {
		return errors.New("invalid recorded environment")
	}
	reader := NewReader()
	matches := func(commit string) (bool, error) {
		raw, err := committedFile(ctx, s.dir, commit, bindingsPath, false)
		if err != nil {
			return false, err
		}
		past, err := reader.exportedPlatform(s.scope, s.spec, raw)
		if err != nil {
			return false, err
		}
		m, err := s.scope.retained(past)
		if err != nil {
			return false, err
		}
		return local.equal(m) && sameOtherBindings(p, *past), nil
	}
	match, err := matches(base)
	if err != nil {
		return err
	}
	if record.source == base {
		if !match {
			return errors.New("recorded volume differs from its imported revision")
		}
		return s.scope.checkPublished(ctx)
	}
	// Bound the local history walk. An incomplete history cannot prove
	// that the device's own export was ever shared.
	const limit = 128
	raw, err := checkoutObject(ctx, s.dir, "rev-list", "--first-parent", "--ancestry-path", "--reverse", "--max-count="+strconv.Itoa(limit+1), base+".."+s.scope.Commit, "--", bindingsPath)
	commits := strings.Fields(string(raw))
	if err != nil || len(commits) > limit {
		return errors.New("cannot verify volume publication history")
	}
	for _, commit := range commits {
		if !commitID.MatchString(commit) {
			return errors.New("invalid volume publication history")
		}
		if commit == s.scope.Commit {
			break
		}
		next, err := matches(commit)
		if err != nil {
			return err
		}
		if next && !match {
			return s.scope.checkPublished(ctx)
		}
		match = next
	}
	return errors.New("cannot confirm the local volume export was published")
}
