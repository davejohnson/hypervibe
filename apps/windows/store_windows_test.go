//go:build storetest

package main

import (
	"os"
	"path/filepath"
	"testing"
)

// The outer Windows test reads the exported file without the package identity.
func TestPackagedHandoff(t *testing.T) {
	installed, err := packaged()
	if err != nil || !installed {
		t.Fatalf("missing package identity: %v", err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir, err := os.UserConfigDir()
	if err != nil {
		t.Fatal(err)
	}
	saved, err := startup(filepath.Join(dir, "Hypervibe", "project.txt"), func() {
		t.Fatal("lost the existing project on upgrade")
	})
	if err != nil || saved != `C:\Previous Project` {
		t.Fatalf("unexpected project after upgrade: %q, %v", saved, err)
	}
	if _, err := extensionFolder(filepath.Dir(exe), installed); err != nil {
		t.Fatal(err)
	}
}
