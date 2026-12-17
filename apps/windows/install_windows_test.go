package main

import "testing"

func TestPortableHasNoWindowsStartupTask(t *testing.T) {
	if installed, err := packaged(); err != nil || installed {
		t.Fatalf("unpackaged executable: installed = %v, error = %v", installed, err)
	}
	root := t.TempDir()
	if folder, err := extensionFolder(root, false); err != nil || folder != root {
		t.Fatalf("portable package moved the extension: %s, %v", folder, err)
	}
}
