package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestExtensionExportOnUpgrade(t *testing.T) {
	root := t.TempDir()
	out := filepath.Join(t.TempDir(), "Claude folder")
	for _, version := range []string{"previous", "current"} {
		if err := os.WriteFile(filepath.Join(root, extensionName), []byte(version), 0600); err != nil {
			t.Fatal(err)
		}
		if err := exportExtension(root, out); err != nil {
			t.Fatal(err)
		}
		if data, err := os.ReadFile(filepath.Join(out, extensionName)); err != nil || string(data) != version {
			t.Fatalf("exported %q: %v", data, err)
		}
	}
	if err := exportExtension(t.TempDir(), out); err == nil {
		t.Fatal("missing extension reported success")
	}
	if data, err := os.ReadFile(filepath.Join(out, extensionName)); err != nil || string(data) != "current" {
		t.Fatalf("failed copy changed last extension: %q, %v", data, err)
	}
}
