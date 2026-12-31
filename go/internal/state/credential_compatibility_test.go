package state

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json/jsontext"
	"errors"
	"os"
	"strings"
	"unicode"

	"golang.org/x/crypto/nacl/secretbox"
)

// JavaScript trim() includes the byte-order mark and excludes NEXT LINE.
// Treating a nonblank override as blank could select another operator's key.
func keyWhitespace(r rune) bool {
	return r == '\ufeff' || r != '\u0085' && unicode.IsSpace(r)
}

// Match SecretStore's precedence without creating a missing key or repairing
// permissions. Callers supply the selected data directory and override explicitly.
func withCredentialKey(ctx context.Context, dir, override string, use func(*[32]byte) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	var key [32]byte
	defer clear(key[:])
	encoded := []byte(strings.TrimFunc(override, keyWhitespace))
	if len(encoded) == 0 {
		raw, err := readKeyFile(ctx, dir)
		defer clear(raw)
		if err != nil {
			return errors.New("cannot safely read the local credential key")
		}
		encoded = bytes.TrimFunc(raw, keyWhitespace)
	} else {
		defer clear(encoded)
	}
	if len(encoded) != hex.EncodedLen(len(key)) {
		return errors.New("invalid credential key")
	}
	if _, err := hex.Decode(key[:], encoded); err != nil {
		return errors.New("invalid credential key")
	}
	return use(&key)
}

func readKeyFile(ctx context.Context, dir string) (raw []byte, err error) {
	const name = ".secret-key"
	before, err := os.Lstat(dir)
	if err != nil || !before.IsDir() || !private(before) {
		return nil, errors.New("invalid credential directory")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, root.Close()) }()
	opened, err := root.Stat(".")
	if err != nil || !os.SameFile(before, opened) {
		return nil, errors.New("credential directory replaced")
	}
	info, err := root.Lstat(name)
	if err != nil || !info.Mode().IsRegular() || !private(info) || info.Size() > 256 {
		return nil, errors.New("invalid credential key file")
	}
	raw, err = copyPart(root, name, info, info.Size())
	if err != nil {
		return raw, err
	}
	current, err := root.Lstat(name)
	if err != nil || !unchanged(info, current) || !private(current) {
		return raw, errors.New("credential key changed")
	}
	after, err := os.Lstat(dir)
	if err != nil || !unchanged(before, after) || !private(after) {
		return raw, errors.New("credential directory changed")
	}
	return raw, ctx.Err()
}

// SecretStore writes standard base64 of a 24-byte nonce followed by the
// combined SecretBox output. Only pass authenticated JSON objects to the
// consumer. The borrowed bytes are cleared as soon as it returns.
func withCredential(key *[32]byte, encoded string, use func([]byte) error) error {
	const nonceSize = 24
	invalid := errors.New("cannot read encrypted credential")
	if len(encoded) > 1<<20 || strings.ContainsAny(encoded, "\r\n") {
		return invalid
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil || len(raw) < nonceSize+secretbox.Overhead {
		return invalid
	}
	plain, ok := secretbox.Open(nil, raw[nonceSize:], (*[nonceSize]byte)(raw), key)
	if !ok {
		return invalid
	}
	defer clear(plain)
	doc := jsontext.Value(plain)
	if doc.Kind() != '{' || !doc.IsValid() {
		return invalid
	}
	return use(plain)
}
