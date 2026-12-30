//go:build linux || darwin

package opentofu

import (
	"context"
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Test the process boundary independently of the installed engine fixture.
func engine(t *testing.T, script string) Workspace {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "tofu")
	if err := os.WriteFile(path, []byte("#!/bin/sh\nset -eu\n"+script), 0700); err != nil {
		t.Fatal(err)
	}
	return Workspace{Binary: path, Directory: dir}
}

const version = `if [ "$1" = "version" ]; then
  test -z "${TF_ENCRYPTION-}"
  test "$#" = 2 && test "$2" = "-json" || exit 1
  echo '{"terraform_version":"1.13.9","provider_selections":{"registry.opentofu.org/hashicorp/google":"8.9.0"}}'
  exit
fi
`

func TestPrivateInspection(t *testing.T) {
	t.Setenv("TF_CLI_ARGS_show", "untrusted")
	t.Setenv("GOOGLE_APPLICATION_CREDENTIALS", "private-credentials")
	t.Setenv("TF_LOG", "trace")
	t.Setenv("TF_ENCRYPTION", "untrusted")
	for _, tc := range []struct {
		name, script string
		accept       bool
	}{
		{"ok", "cat result", true},
		{"process error", "echo private-stdout; echo private-stderr >&2; exit 1", false},
		{"invalid JSON", "echo private-stdout", false},
		{"excess output", "cat result; /usr/bin/printf '%9000000s' ' '", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := engine(t, version+`
test "$#" = 4 && test "$1" = show && test "$2" = -json && test "$3" = -no-color || exit 1
test "$4" = "$HOME/reviewed.tfplan"
test "$TMPDIR" = "$HOME"
test -n "$TF_ENCRYPTION" && test "$TF_ENCRYPTION" != untrusted || exit 1
test "$(cat "$4")" = verified
test -z "${TF_CLI_ARGS_show-}${GOOGLE_APPLICATION_CREDENTIALS-}${TF_LOG-}"
echo "$4" > staged
`+tc.script)
			if err := os.WriteFile(filepath.Join(w.Directory, "result"), []byte(example), 0600); err != nil {
				t.Fatal(err)
			}
			parsed, err := w.CloudRunInspector(rand.Text()+rand.Text())(t.Context(), target(), []byte("verified"))
			if tc.accept != (err == nil) || tc.accept != (parsed != nil && len(parsed.Changes) > 0) || err != nil && (parsed != nil || strings.Contains(err.Error(), "private-")) {
				t.Fatalf("invalid inspection result: %v", err)
			}
			staged, err := os.ReadFile(filepath.Join(w.Directory, "staged"))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(strings.TrimSpace(string(staged))); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("private plan retained")
			}
		})
	}
}

func TestRejectBeforeShow(t *testing.T) {
	for _, tc := range []struct{ name, from, to string }{
		{"wrong engine", "1.13.9", "1.13.8"},
		{"wrong provider", "8.9.0", "8.8.0"},
		{"missing provider", google, "unexpected"},
		{"extra provider", `"8.9.0"`, `"8.9.0","extra":"1"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := engine(t, strings.Replace(version, tc.from, tc.to, 1)+"echo unexpected > ran-show")
			if _, err := w.CloudRunInspector(rand.Text()+rand.Text())(t.Context(), target(), []byte("verified")); err == nil {
				t.Fatal("unexpected version accepted")
			}
			if _, err := os.Stat(filepath.Join(w.Directory, "ran-show")); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("show executed despite mismatched versions")
			}
		})
	}
	w := engine(t, "echo unexpected > ran")
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := w.CloudRunInspector(rand.Text()+rand.Text())(ctx, target(), []byte("verified")); !errors.Is(err, context.Canceled) {
		t.Fatal("ignored cancellation")
	}
	if err := os.Chmod(w.Directory, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := w.CloudRunInspector(rand.Text()+rand.Text())(t.Context(), target(), []byte("verified")); err == nil {
		t.Fatal("accepted shared workspace")
	}
	if _, err := os.Stat(filepath.Join(w.Directory, "ran")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("launched without private workspace or after cancellation")
	}
}
