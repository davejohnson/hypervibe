//go:build integration

package state

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Only the test reads encrypted columns. Keep all synthetic material off
// command lines, test output and the operator's filesystem.
type credentialFixture struct {
	Operation  string          `json:"operation"`
	Connection json.RawMessage `json:"connection"`
	Session    json.RawMessage `json:"session"`
	Returned   []string        `json:"returned"`
}

func (f credentialFixture) typescript(t *testing.T, dir, override, operation string) {
	t.Helper()
	f.Operation = operation
	input, err := json.Marshal(f)
	if err != nil {
		t.Fatal("could not encode synthetic credentials")
	}
	defer clear(input)
	script, err := filepath.Abs("../../../test/runtime/credentials.mjs")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", script)
	cmd.Dir = dir
	cmd.Env = []string{"HOME=" + dir, "USERPROFILE=" + dir, "HYPERVIBE_DATA_DIR=" + dir, "HYPERVIBE_SECRET_KEY=" + override}
	cmd.Stdin = bytes.NewReader(input)
	if err := cmd.Run(); err != nil {
		t.Fatalf("TypeScript credential %s failed (check the runtime test build): %v", operation, err)
	}
}

func TestCredentialInteroperability(t *testing.T) {
	for _, source := range []string{"file", "environment"} {
		t.Run(source, func(t *testing.T) {
			dir, err := filepath.EvalSymlinks(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			t.Setenv("HYPERVIBE_DATA_DIR", dir)
			override := ""
			if source == "environment" {
				override = "\ufeff  " + strings.ToUpper(hex.EncodeToString(randomKey(t))) + "\n"
			}
			fixture := credentialFixture{
				Connection: json.RawMessage(`{"token":"` + rand.Text() + `","nested":{"name":"café 🌲","flags":[true,null,42]}}`),
				Session:    json.RawMessage(`{"refresh":"` + rand.Text() + `","expiresAt":"2031-04-12T03:04:05Z"}`),
			}
			fixture.typescript(t, dir, override, "write")
			if source == "environment" {
				// A second operator's file must not override an injected key.
				writeKey(t, dir, randomKey(t))
			}
			checkFiles := unchangedFixture(t, dir)
			err = NewReader().withSnapshot(t.Context(), func(db *sql.DB) error {
				var connection, session string
				err := db.QueryRowContext(t.Context(), `
					SELECT credentials_encrypted FROM connections WHERE provider = 'aws' AND scope = 'team/app'`).Scan(&connection)
				if err != nil {
					return err
				}
				err = db.QueryRowContext(t.Context(), `
					SELECT session_encrypted FROM cloud_sign_ins WHERE provider = 'aws' AND status = 'active'`).Scan(&session)
				if err != nil {
					return err
				}
				// An override belonging to a different operator must fail even
				// when the correct key exists on disk. Never try both keys.
				wrong := hex.EncodeToString(randomKey(t))
				err = withCredentialKey(t.Context(), dir, wrong, func(key *[32]byte) error {
					return withCredential(key, connection, func([]byte) error {
						t.Fatal("another operator could read the connection")
						return nil
					})
				})
				if err == nil {
					return errors.New("expected the other operator's key to be refused")
				}
				for i, record := range []string{connection, session} {
					expected := []json.RawMessage{fixture.Connection, fixture.Session}[i]
					err = withCredentialKey(t.Context(), dir, override, func(key *[32]byte) error {
						return withCredential(key, record, func(plain []byte) error {
							if !bytes.Equal(plain, expected) {
								return errors.New("credential contents differ")
							}
							fixture.Returned = append(fixture.Returned, sealFixture(t, key, plain))
							return nil
						})
					})
					if err != nil {
						return err
					}
				}
				return nil
			})
			if err != nil || len(fixture.Returned) != 2 {
				t.Fatalf("could not read both synthetic records: %v", err)
			}
			checkFiles()
			fixture.typescript(t, dir, override, "verify")
		})
	}
}

func unchangedFixture(t *testing.T, dir string) func() {
	t.Helper()
	files, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var checks []func()
	for _, file := range files {
		name := filepath.Join(dir, file.Name())
		info, err := file.Info()
		if err != nil {
			t.Fatal(err)
		}
		before, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		checks = append(checks, func() {
			defer clear(before)
			after, err := os.ReadFile(name)
			if err != nil {
				t.Fatal(err)
			}
			defer clear(after)
			current, err := os.Lstat(name)
			if err != nil || !unchanged(info, current) || info.Mode() != current.Mode() || !bytes.Equal(before, after) {
				t.Fatal("credential read changed a fixture file")
			}
		})
	}
	return func() {
		after, err := os.ReadDir(dir)
		if err != nil || len(files) != len(after) {
			t.Fatal("credential read changed the directory contents")
		}
		for _, check := range checks {
			check()
		}
	}
}
