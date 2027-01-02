//go:build integration

package state

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/davejohnson/hypervibe/go/internal/planner/serviceplan"
)

func cloudRunFixture(t *testing.T, variant string) (*applyFixture, serviceplan.CloudRunTarget) {
	t.Helper()
	return seedCloudRun(t, map[string]string{"variant": variant})
}

func seedCloudRun(t *testing.T, input map[string]string) (*applyFixture, serviceplan.CloudRunTarget) {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HYPERVIBE_DATA_DIR", dir)
	script, err := filepath.Abs("../../../test/runtime/cloud-run-approval.mjs")
	if err != nil {
		t.Fatal(err)
	}
	f := &applyFixture{dir: dir, script: script}
	var target serviceplan.CloudRunTarget
	f.typescript(t, input, &target)
	return f, target
}

func recordedChanges(_ context.Context, _ serviceplan.CloudRunScope, data []byte) (*serviceplan.Inspection, error) {
	var result serviceplan.Inspection
	err := json.Unmarshal(data, &result, json.RejectUnknownMembers(true))
	return &result, err
}

func TestCloudRunApproval(t *testing.T) {
	f, target := cloudRunFixture(t, "")
	reader := NewReader()
	if err := reader.CheckCloudRunApproval(t.Context(), target, recordedChanges); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		change func(*serviceplan.CloudRunTarget)
	}{
		{"local project", func(v *serviceplan.CloudRunTarget) { v.ProjectID = v.EnvironmentID }},
		{"local environment", func(v *serviceplan.CloudRunTarget) { v.EnvironmentID = v.ProjectID }},
		{"review id", func(v *serviceplan.CloudRunTarget) { v.PlanID = v.EnginePlanID }},
		{"engine id", func(v *serviceplan.CloudRunTarget) { v.EnginePlanID = v.PlanID }},
		{"path traversal", func(v *serviceplan.CloudRunTarget) { v.EnginePlanID = "../other" }},
		{"native project", func(v *serviceplan.CloudRunTarget) { v.GCPProjectID = "another-project" }},
		{"native region", func(v *serviceplan.CloudRunTarget) { v.Region = "europe-west1" }},
		{"spec", func(v *serviceplan.CloudRunTarget) { v.SpecRevision++ }},
		{"generation", func(v *serviceplan.CloudRunTarget) { v.Generations["port"] = "2" }},
		{"missing generation", func(v *serviceplan.CloudRunTarget) { delete(v.Generations, "port") }},
		{"configuration", func(v *serviceplan.CloudRunTarget) {
			v.Configuration = bytes.ReplaceAll(v.Configuration, []byte("9090"), []byte("8080"))
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			v := target
			v.Generations = maps.Clone(target.Generations)
			tc.change(&v)
			err := reader.CheckCloudRunApproval(t.Context(), v, func(context.Context, serviceplan.CloudRunScope, []byte) (*serviceplan.Inspection, error) {
				t.Fatal("inspected a plan for the wrong target")
				return nil, nil
			})
			if err == nil {
				t.Fatal("accepted a different target")
			}
		})
	}
	for _, tc := range []struct{ name, before, after string }{
		{"unreviewed operation", `"action":"noop"`, `"action":"delete"`},
		{"different field", `"container_port"`, `"unexpected_field"`},
		{"blocked address", `"unsupported":[]`, `"unsupported":["google_cloud_run_v2_service.extra"]`},
		{"access", `"anyone on the internet"`, `"unknown"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := reader.CheckCloudRunApproval(t.Context(), target, func(ctx context.Context, scope serviceplan.CloudRunScope, raw []byte) (*serviceplan.Inspection, error) {
				if !bytes.Contains(raw, []byte(tc.before)) {
					t.Fatal("fixture no longer exercises case")
				}
				return recordedChanges(ctx, scope, bytes.Replace(raw, []byte(tc.before), []byte(tc.after), 1))
			})
			if err == nil {
				t.Fatal("accepted different observed changes")
			}
		})
	}
	t.Run("inspector failure", func(t *testing.T) {
		err := reader.CheckCloudRunApproval(t.Context(), target, func(context.Context, serviceplan.CloudRunScope, []byte) (*serviceplan.Inspection, error) {
			return nil, errors.New("private-provider-output")
		})
		if err == nil || strings.Contains(err.Error(), "private-provider-output") {
			t.Fatal("unsafe inspection failure")
		}
	})
	t.Run("same generation on another service", func(t *testing.T) {
		const update = "UPDATE environments SET platform_bindings=json_set(platform_bindings,'$.services.port.serviceId',?)"
		f.edit(t, database, update, "other")
		defer f.edit(t, database, update, "port")
		if err := reader.CheckCloudRunApproval(t.Context(), target, recordedChanges); err == nil {
			t.Fatal("accepted a different native Cloud Run service")
		}
	})
	f.edit(t, database, "UPDATE runs SET plan=json_set(plan,'$.warnings',json('[\"different\"]')) WHERE id=?", target.PlanID)
	if err := reader.CheckCloudRunApproval(t.Context(), target, recordedChanges); err == nil {
		t.Fatal("ignored an edited native plan")
	}
}

func TestCloudRunBrowserDisagreement(t *testing.T) {
	for _, tc := range []struct{ variant, want string }{
		{"operation", "action differs"},
		{"provider", "files or versions"},
		{"omitted", "incomplete or blocked"},
		{"cost", "action differs"},
		{"mapping", "configuration does not match"},
	} {
		t.Run(tc.variant, func(t *testing.T) {
			_, target := cloudRunFixture(t, tc.variant)
			err := NewReader().CheckCloudRunApproval(t.Context(), target, recordedChanges)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("expected %s rejection, got %v", tc.want, err)
			}
		})
	}
}

func TestCloudRunRejectsConflictingBindings(t *testing.T) {
	f, target := cloudRunFixture(t, "")
	reader := NewReader()
	if err := reader.CheckCloudRunApproval(t.Context(), target, recordedChanges); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ name, path, value string }{
		{"different region", "$.region", `"europe-west1"`},
		{"active project state", "$.projectState", `{"stage":"active"}`},
		{"state transfer", "$.projectState", `{"stage":"transfer"}`},
		{"unknown state", "$.projectState", "null"},
		{"job", "$.services.port.jobName", `"job"`},
		{"worker", "$.services.port.workerPoolName", `"worker"`},
		{"engine provider as hosting", "$.provider", `"gcp"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f.edit(t, database, "UPDATE environments SET platform_bindings=json_set(platform_bindings,?,json(?))", tc.path, tc.value)
			defer f.edit(t, database, "UPDATE environments SET platform_bindings=json_remove(platform_bindings,?)", tc.path)
			if err := reader.CheckCloudRunApproval(t.Context(), target, func(context.Context, serviceplan.CloudRunScope, []byte) (*serviceplan.Inspection, error) {
				t.Fatal("inspected a plan for conflicting bindings")
				return nil, nil
			}); err == nil {
				t.Fatal("accepted conflicting bindings")
			}
		})
	}
}

func savedFile(f *applyFixture, target serviceplan.CloudRunTarget, suffix string) string {
	return filepath.Join(f.dir, "engine", "gcp", target.ProjectID, target.EnvironmentID, "environment", "plans", target.EnginePlanID+suffix)
}

func TestCloudRunPrivateFiles(t *testing.T) {
	f, target := cloudRunFixture(t, "")
	reader := NewReader()
	for _, suffix := range []string{".tfplan", ".config.json"} {
		path := savedFile(f, target, suffix)
		original, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		write := func(data []byte) {
			t.Helper()
			if err := os.WriteFile(path, data, 0600); err != nil {
				t.Fatal(err)
			}
		}
		reject := func() {
			t.Helper()
			if err := reader.CheckCloudRunApproval(t.Context(), target, func(context.Context, serviceplan.CloudRunScope, []byte) (*serviceplan.Inspection, error) {
				t.Fatal("inspected an unverified file")
				return nil, nil
			}); err == nil || strings.Contains(err.Error(), f.dir) {
				t.Fatalf("unsafe %s result: %v", suffix, err)
			}
		}
		if suffix == ".config.json" {
			write(append([]byte(" \n"), original...))
			if err := reader.CheckCloudRunApproval(t.Context(), target, recordedChanges); err != nil {
				t.Fatal(err)
			}
			write(bytes.ReplaceAll(original, []byte("9090"), []byte("8080")))
		} else {
			write(append([]byte(" \n"), original...))
		}
		reject()
		write(original)
		if err := os.Chmod(path, 0644); err != nil {
			t.Fatal(err)
		}
		reject()
		if err := os.Chmod(path, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(path, path+".copy"); err != nil {
			t.Fatal(err)
		}
		reject()
		if err := os.Symlink(path+".copy", path); err != nil {
			t.Fatal(err)
		}
		reject()
		if err := os.Rename(path+".copy", path); err != nil {
			t.Fatal(err)
		}
	}
}

func TestCloudRunApprovalChangesDuringInspection(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(*testing.T, *applyFixture, serviceplan.CloudRunTarget)
	}{
		{"approval withdrawn", func(t *testing.T, f *applyFixture, v serviceplan.CloudRunTarget) {
			f.edit(t, reviews, "DELETE FROM approvals")
		}},
		{"different owner", func(t *testing.T, f *applyFixture, v serviceplan.CloudRunTarget) {
			f.edit(t, reviews, "UPDATE approvals SET ownerId=?", v.EnvironmentID)
		}},
		{"approval consumed", func(t *testing.T, f *applyFixture, v serviceplan.CloudRunTarget) {
			f.edit(t, database, `INSERT INTO runs (id,project_id,environment_id,type,status,plan,receipts,started_at,created_at)
				SELECT ?,project_id,environment_id,'apply','running',json_object('planRunId',id),'[]',created_at,created_at
				FROM runs WHERE id=?`, v.EnginePlanID, v.PlanID)
		}},
		{"new revision", func(t *testing.T, f *applyFixture, v serviceplan.CloudRunTarget) {
			f.edit(t, database, "UPDATE project_specs SET revision=2")
		}},
		{"rebound environment", func(t *testing.T, f *applyFixture, v serviceplan.CloudRunTarget) {
			f.edit(t, database, "UPDATE environments SET platform_bindings=json_set(platform_bindings,'$.projectId','different')")
		}},
		{"replaced plan", func(t *testing.T, f *applyFixture, v serviceplan.CloudRunTarget) {
			if err := os.WriteFile(savedFile(f, v, ".tfplan"), []byte("changed"), 0600); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, target := cloudRunFixture(t, "")
			inspected := false
			err := NewReader().CheckCloudRunApproval(t.Context(), target, func(ctx context.Context, scope serviceplan.CloudRunScope, raw []byte) (*serviceplan.Inspection, error) {
				inspected = true
				tc.change(t, f, target)
				return recordedChanges(ctx, scope, raw)
			})
			if !inspected || err == nil {
				t.Fatalf("late change, inspected=%t: %v", inspected, err)
			}
		})
	}
}
