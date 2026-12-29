package state

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"golang.org/x/crypto/nacl/secretbox"
)

func randomKey(t *testing.T) []byte {
	t.Helper()
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { clear(key) })
	return key
}

func writeKey(t *testing.T, dir string, key []byte) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, ".secret-key"), []byte("\ufeff"+hex.EncodeToString(key)+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
}

// Only tests seal new data. A fresh nonce is required for every message.
func sealFixture(t *testing.T, key *[32]byte, plain []byte) string {
	t.Helper()
	var nonce [24]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		t.Fatal(err)
	}
	sealed := secretbox.Seal(nil, plain, &nonce, key)
	return base64.StdEncoding.EncodeToString(append(nonce[:], sealed...))
}

func TestCredentialRequiresAuthenticatedObject(t *testing.T) {
	key := (*[32]byte)(randomKey(t))
	plain := []byte(`{"token":"` + rand.Text() + `"}`)
	sealed := sealFixture(t, key, plain)
	var retained []byte
	consumerError := errors.New("consumer failed")
	if err := withCredential(key, sealed, func(value []byte) error {
		if !bytes.Equal(value, plain) {
			t.Fatal("credential changed")
		}
		retained = value
		return consumerError
	}); !errors.Is(err, consumerError) {
		t.Fatal("credential consumer failure was lost")
	}
	if len(retained) == 0 || !bytes.Equal(retained, make([]byte, len(plain))) {
		t.Fatal("temporary plaintext was not cleared")
	}

	other := (*[32]byte)(randomKey(t))
	for name, record := range map[string]string{
		"other operator": sealFixture(t, other, plain),
		"truncated":      sealed[:len(sealed)-4],
		"empty":          "",
		"short":          base64.StdEncoding.EncodeToString([]byte("short")),
		"invalid base64": "!" + sealed,
		"split base64":   sealed + "\n",
		"oversized":      strings.Repeat("A", (1<<20)+4),
		"not JSON":       sealFixture(t, key, []byte(rand.Text())),
		"array":          sealFixture(t, key, []byte(`[]`)),
		"null":           sealFixture(t, key, []byte(`null`)),
		"duplicate":      sealFixture(t, key, []byte(`{"scope":"a","scope":"b"}`)),
		"invalid UTF-8":  sealFixture(t, key, []byte("{\"value\":\"\xff\"}")),
	} {
		t.Run(name, func(t *testing.T) {
			err := withCredential(key, record, func([]byte) error {
				t.Fatal("unverified data reached the consumer")
				return nil
			})
			if err == nil || strings.Contains(err.Error(), string(plain)) || record != "" && strings.Contains(err.Error(), record) {
				t.Fatal("expected a safe credential error")
			}
		})
	}
}

func TestReadCredentialKey(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, ".secret-key")
	refuse := func(override string) {
		t.Helper()
		err := withCredentialKey(t.Context(), dir, override, func(*[32]byte) error {
			t.Fatal("unexpected key selection")
			return nil
		})
		if err == nil || override != "" && strings.Contains(err.Error(), override) {
			t.Fatal("expected a safe key error")
		}
	}
	refuse("")
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatal("the reader created a missing key")
	}
	fileKey := randomKey(t)
	writeKey(t, dir, fileKey)
	refuse(rand.Text())
	refuse("\u0085")
	if runtime.GOOS != "windows" {
		if err := os.Chmod(path, 0644); err != nil {
			t.Fatal(err)
		}
		refuse("")
		info, err := os.Lstat(path)
		if err != nil || info.Mode().Perm() != 0644 {
			t.Fatal("the reader changed key permissions")
		}
		if err := os.Chmod(path, 0600); err != nil {
			t.Fatal(err)
		}
	}
	var retained *[32]byte
	if err := withCredentialKey(t.Context(), dir, "  ", func(key *[32]byte) error {
		if !bytes.Equal(fileKey, key[:]) {
			t.Fatal("key file changed")
		}
		retained = key
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if retained == nil || *retained != [32]byte{} {
		t.Fatal("temporary key was not cleared")
	}
	if err := os.WriteFile(path, []byte(strings.Repeat("G", 64)), 0600); err != nil {
		t.Fatal(err)
	}
	refuse("")
	writeKey(t, dir, fileKey)
	if err := os.Rename(path, path+".other"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(path+".other", path); err != nil {
		t.Fatal(err)
	}
	refuse("")
}
