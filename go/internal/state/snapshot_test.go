package state

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestCancelledProfileCheckCannotAllowSetup(t *testing.T) {
	t.Setenv("HYPERVIBE_DATA_DIR", t.TempDir())
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := RequireEmptyProfile(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation, got %v", err)
	}
}

func TestReplacedEmptyDirectoryIsNotFresh(t *testing.T) {
	dir := t.TempDir()
	before, err := os.Lstat(dir)
	if err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	// Hold the original empty directory open while the path the caller
	// resolves now refers to a different, populated directory.
	replacement := t.TempDir()
	if err := os.WriteFile(filepath.Join(replacement, database), []byte("state"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := captureDirectory(t.Context(), replacement, before, root, stateOnly); err == nil {
		t.Fatal("replacement during discovery could trigger a new credential request")
	}
	// The populated path could also be restored between OpenRoot and
	// the final path check, leaving a handle to the empty directory.
	restored, err := os.Lstat(replacement)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := captureDirectory(t.Context(), replacement, restored, root, stateOnly); err == nil {
		t.Fatal("inspected a different directory than the one selected")
	}
}

func TestRejectUnsupportedFilesBeforeOpeningSQLite(t *testing.T) {
	for _, name := range []string{"oversized", "rollback journal", "plugins", "symlink"} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			t.Setenv("HYPERVIBE_DATA_DIR", dir)
			if err := os.Chmod(dir, 0700); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(dir, database)
			if err := os.WriteFile(path, []byte("state"), 0600); err != nil {
				t.Fatal(err)
			}
			if image, err := capture(t.Context(), stateOnly); err != nil || string(image[database].data) != "state" {
				t.Fatalf("could not capture the original private file: %v", err)
			}
			var err error
			switch name {
			case "oversized":
				err = os.Truncate(path, maxSnapshot+1)
			case "rollback journal":
				err = os.WriteFile(path+"-journal", nil, 0600)
			case "plugins":
				err = os.WriteFile(filepath.Join(dir, "plugins.json"), nil, 0600)
			case "symlink":
				if err := os.Rename(path, path+".original"); err != nil {
					t.Fatal(err)
				}
				err = os.Symlink(database+".original", path)
			}
			if err != nil {
				t.Fatal(err)
			}
			if _, err := capture(t.Context(), stateOnly); err == nil {
				t.Fatal("accepted unsafe local state")
			}
		})
	}
}
