package state

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestProjectDocument(t *testing.T) {
	const raw = `{"version":1,"project":"demo","environments":{"prod":{"hosting":{"provider":"azure","engine":"old"},"services":{"web":{}},"deploy":{}}}}`
	var spec projectFile
	if err := decodeDocument([]byte(raw), &spec); err != nil {
		t.Fatal(err)
	}
	summary, err := NewReader().summarize(spec, bindingsFile{})
	if err != nil || len(summary.Environments) != 1 || len(summary.Environments[0].Services) != 1 ||
		summary.Environments[0].Services[0].WorkloadKind != "web" {
		t.Fatalf("missing web default: %+v, %v", summary, err)
	}
	for _, value := range []string{`null`, `{"workloadKind":null}`, `{"workloadKind":""}`, `{"workloadKind":"web","workloadKind":"worker"}`} {
		var invalid projectFile
		if err := decodeDocument([]byte(strings.Replace(raw, `"web":{}`, `"web":`+value, 1)), &invalid); err == nil {
			t.Errorf("ambiguous service reached the web default: %s", value)
		}
	}
}

func TestCheckoutSelection(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{".git", ".hypervibe", "child"} {
		if err := os.Mkdir(filepath.Join(dir, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	spec := filepath.Join(dir, ".hypervibe", "spec.json")
	if err := os.WriteFile(spec, []byte(`{"version":1,"project":"demo","environments":{}}`), 0600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(filepath.Join(dir, "child"))
	t.Setenv("HYPERVIBE_DISABLE_REPO_SPEC", "0")
	reader := NewReader()
	if _, err := reader.Project(t.Context(), "demo"); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HYPERVIBE_DISABLE_REPO_SPEC", "yes")
	if _, err := reader.Project(t.Context(), "demo"); err == nil {
		t.Fatal("read disabled checkout")
	}
	t.Setenv("HYPERVIBE_DISABLE_REPO_SPEC", "0")
	if err := os.Mkdir(".git", 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := reader.Project(t.Context(), "demo"); err == nil {
		t.Fatal("used a parent project's spec in a nested checkout")
	}
	if err := os.Mkdir("app", 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(dir, "alias")
	if err := os.Symlink(filepath.Join(dir, "child", "app"), alias); err != nil {
		t.Fatal(err)
	}
	t.Chdir("app")
	t.Setenv("PWD", alias)
	if _, err := reader.Project(t.Context(), "demo"); err == nil {
		t.Fatal("the logical working directory selected another checkout")
	}
}
