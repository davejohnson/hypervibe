package state

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// Stop at the nearest Git marker, including the file used by a worktree.
// A checkout without a spec must never inherit another project's settings.
func checkoutDirectory() (string, error) {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("HYPERVIBE_DISABLE_REPO_SPEC"))) {
	case "1", "true", "yes":
		return "", errors.New("repository reads disabled")
	}
	dir, err := workingDirectory()
	if err != nil {
		return "", err
	}
	dir, err = findCheckout(dir)
	if err == nil && dir == "" {
		return "", errors.New("no Git checkout")
	}
	return dir, err
}

func workingDirectory() (string, error) {
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	// Getwd can honor PWD through a symlink whose parents belong to
	// another checkout. Walk the parents of the physical directory.
	return filepath.EvalSymlinks(dir)
}

func findCheckout(dir string) (string, error) {
	for {
		info, err := os.Lstat(filepath.Join(dir, ".git"))
		if err == nil && (info.IsDir() || info.Mode().IsRegular()) {
			return filepath.Join(dir, ".hypervibe"), nil
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return "", errors.New("no supported Git checkout")
		}
		if dir == filepath.Dir(dir) {
			return "", nil
		}
		dir = filepath.Dir(dir)
	}
}

// Read both files from one directory and reject a concurrent replacement.
// An absent export is allowed. An unreadable or empty export is an error.
func readCheckout(ctx context.Context) (spec, bindings []byte, err error) {
	dir, err := checkoutDirectory()
	if err != nil {
		return nil, nil, err
	}
	return readCheckoutFiles(ctx, dir)
}

func readCheckoutFiles(ctx context.Context, dir string) (spec, bindings []byte, err error) {
	before, err := os.Lstat(dir)
	if err != nil || !before.IsDir() {
		return nil, nil, errors.New("missing or unsafe project directory")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, nil, err
	}
	defer func() { err = errors.Join(err, root.Close()) }()
	opened, err := root.Stat(".")
	if err != nil || !os.SameFile(before, opened) {
		return nil, nil, errors.New("project directory replaced")
	}
	names := []string{"spec.json", "bindings.json"}
	files := make(map[string]fs.FileInfo)
	for _, name := range names {
		info, err := root.Lstat(name)
		if name == "bindings.json" && errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 || info.Size() > 1<<20 {
			return nil, nil, fmt.Errorf("missing, unsafe or oversized %s", name)
		}
		files[name] = info
	}
	data := make(map[string][]byte)
	for name, info := range files {
		if err := ctx.Err(); err != nil {
			return nil, nil, err
		}
		data[name], err = copyPart(root, name, info, info.Size())
		if err != nil {
			return nil, nil, err
		}
	}
	for _, name := range names {
		current, err := root.Lstat(name)
		if files[name] == nil && errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil || files[name] == nil || !unchanged(files[name], current) {
			return nil, nil, errors.New("checkout files changed")
		}
	}
	after, err := os.Lstat(dir)
	if err != nil || !unchanged(before, after) {
		return nil, nil, errors.New("project directory changed")
	}
	return data["spec.json"], data["bindings.json"], nil
}
