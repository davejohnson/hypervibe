package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestStartup(t *testing.T) {
	const project = "C:\\Users\\Tom\\My App"
	for _, tc := range []struct {
		name           string
		before, during bool
		want           string
		welcomeCount   int
	}{
		{"welcome only once without a project", false, false, "", 1},
		{"existing preview keeps its project", true, false, project, 0},
		{"second instance picks a project during setup", false, true, project, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			config := filepath.Join(t.TempDir(), "Hypervibe", "project.txt")
			save := func() {
				if err := os.MkdirAll(filepath.Dir(config), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(config, []byte(project), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if tc.before {
				save()
			}
			welcomes := 0
			for range 2 {
				got, err := startup(config, func() {
					welcomes++
					if tc.during {
						save()
					}
				})
				if err != nil || got != tc.want {
					t.Fatalf("project = %q, error = %v", got, err)
				}
			}
			if welcomes != tc.welcomeCount {
				t.Fatalf("welcome appeared %d times", welcomes)
			}
		})
	}
}

func TestUnreadableProjectDoesNotTriggerSetup(t *testing.T) {
	if _, err := startup(t.TempDir(), func() { t.Fatal("unexpected welcome") }); err == nil {
		t.Fatal("expected a settings error")
	}
}
