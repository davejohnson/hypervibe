package state

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// The resolver supplies the authorized repository and full commit. Neither
// is inferred from the candidate checkout. Never fetch missing Git objects
// or use filters, credentials or a caller's redirected Git directory.
func pinnedCheckout(ctx context.Context, dir, repository, commit string, spec, bindings []byte) error {
	if !regexp.MustCompile(`^[0-9a-f]{40}([0-9a-f]{24})?$`).MatchString(commit) || !validRepository(repository) {
		return errors.New("missing verified checkout identity")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	git := func(input []byte, args ...string) (string, error) {
		cmd := exec.CommandContext(ctx, "git", append([]string{"--no-replace-objects"}, args...)...)
		cmd.Dir = filepath.Dir(dir)
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull,
			"GIT_TERMINAL_PROMPT=0", "GIT_NO_LAZY_FETCH=1", "GIT_ALLOW_PROTOCOL="}
		cmd.Stdin = bytes.NewReader(input)
		out, err := cmd.Output()
		if err != nil {
			return "", errors.New("cannot verify local Git metadata")
		}
		return strings.TrimSuffix(string(out), "\n"), nil
	}
	remote, err := git(nil, "config", "--local", "--no-includes", "--null", "--get-all", "remote.origin.url")
	if err != nil || !matchesRepository(repository, strings.TrimSuffix(remote, "\x00")) {
		return errors.New("checkout origin does not match the resolved repository")
	}
	head, err := git(nil, "rev-parse", "--verify", "HEAD")
	if err != nil || head != commit {
		return errors.New("checkout is not at the reviewed revision")
	}
	for name, data := range map[string][]byte{"spec.json": spec, "bindings.json": bindings} {
		path := ".hypervibe/" + name
		blob, err := git(data, "hash-object", "--stdin", "--no-filters")
		if err != nil || len(data) == 0 {
			return errors.New("missing checkout recovery file")
		}
		entry, err := git(nil, "ls-tree", commit, "--", path)
		if err != nil || entry != "100644 blob "+blob+"\t"+path {
			return errors.New("checkout recovery file differs from reviewed revision")
		}
	}
	return nil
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
