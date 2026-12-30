package state

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// The resolver supplies the authorized repository and full commit. Neither
// is inferred from the candidate checkout. Never fetch missing Git objects
// or use filters, credentials or a caller's redirected Git directory.
func checkoutObject(ctx context.Context, dir string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "git", append([]string{"--no-replace-objects"}, args...)...)
	cmd.Dir = filepath.Dir(dir)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull,
		"GIT_GRAFT_FILE=" + os.DevNull, "GIT_TERMINAL_PROMPT=0", "GIT_NO_LAZY_FETCH=1", "GIT_ALLOW_PROTOCOL="}
	out, err := cmd.Output()
	if err != nil {
		return nil, errors.New("cannot verify local Git metadata")
	}
	return out, nil
}

func pinnedCheckout(ctx context.Context, dir, repository, commit string, spec, bindings []byte) error {
	base, err := committedBindings(ctx, dir, repository, commit, spec, false)
	if err != nil {
		return err
	}
	if !bytes.Equal(base, bindings) {
		return errors.New("checkout recovery file differs from reviewed revision")
	}
	return nil
}

var commitID = regexp.MustCompile(`^[0-9a-f]{40}([0-9a-f]{24})?$`)

func checkoutDescendsFrom(ctx context.Context, dir, parent, commit string) bool {
	if !commitID.MatchString(parent) || len(parent) != len(commit) || parent == commit {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err := checkoutObject(ctx, dir, "merge-base", "--is-ancestor", parent, commit)
	return err == nil
}

func committedBindings(ctx context.Context, dir, repository, commit string, spec []byte, checkIndex bool) ([]byte, error) {
	if !commitID.MatchString(commit) || !validRepository(repository) {
		return nil, errors.New("missing verified checkout identity")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	remote, err := checkoutObject(ctx, dir, "config", "--local", "--no-includes", "--null", "--get-all", "remote.origin.url")
	if err != nil || !matchesRepository(repository, strings.TrimSuffix(string(remote), "\x00")) {
		return nil, errors.New("checkout origin does not match the resolved repository")
	}
	head, err := checkoutObject(ctx, dir, "rev-parse", "--verify", "HEAD")
	if err != nil || strings.TrimSuffix(string(head), "\n") != commit {
		return nil, errors.New("checkout is not at the reviewed revision")
	}
	raw, err := committedFile(ctx, dir, commit, ".hypervibe/spec.json", checkIndex)
	if err != nil || !bytes.Equal(raw, spec) {
		return nil, errors.New("cannot confirm the reviewed checkout spec")
	}
	return committedFile(ctx, dir, commit, bindingsPath, checkIndex)
}

const bindingsPath = ".hypervibe/bindings.json"

func committedFile(ctx context.Context, dir, commit, path string, checkIndex bool) ([]byte, error) {
	entry, err := checkoutObject(ctx, dir, "ls-tree", "-l", commit, "--", path)
	fields := strings.Fields(string(entry))
	if err != nil || len(fields) != 5 || fields[0] != "100644" || fields[1] != "blob" || fields[4] != path {
		return nil, errors.New("missing committed recovery file")
	}
	size, err := strconv.Atoi(fields[3])
	if err != nil || size <= 0 || size > 1<<20 {
		return nil, errors.New("invalid committed recovery file size")
	}
	if checkIndex {
		index, err := checkoutObject(ctx, dir, "ls-files", "--stage", "--", path)
		if err != nil || string(index) != "100644 "+fields[2]+" 0\t"+path+"\n" {
			return nil, errors.New("staged checkout recovery changes")
		}
	}
	raw, err := checkoutObject(ctx, dir, "cat-file", "blob", fields[2])
	if err != nil || len(raw) != size {
		return nil, errors.New("cannot read committed recovery file")
	}
	return raw, nil
}

func validRepository(repository string) bool {
	return regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9-]*/[a-zA-Z0-9_][a-zA-Z0-9._-]*$`).MatchString(repository)
}

func matchesRepository(repository, url string) bool {
	for _, prefix := range []string{"https://github.com/", "git@github.com:"} {
		if name, ok := strings.CutPrefix(url, prefix); ok {
			return strings.EqualFold(strings.TrimSuffix(name, ".git"), repository)
		}
	}
	return false
}
