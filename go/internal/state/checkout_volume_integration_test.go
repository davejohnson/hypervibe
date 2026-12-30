//go:build integration

package state

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/davejohnson/hypervibe/go/internal/planner"
)

func TestCheckoutVolumeBlocksLocalCreate(t *testing.T) {
	f := newBrowserFixture(t, "scoped")
	claim := f.executionClaim(t, f.First, "")
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, ".hypervibe"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".hypervibe", "bindings.json"), []byte(`{"version":1,"project":"test-app","environments":{"staging":{"platformBindings":{"serviceVolumes":{"web":{"state":"creating"}}}}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(dir)
	driver := testDriver()
	driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
		t.Fatal("untracked checkout reached a duplicate create")
		return VolumeWrite{}, nil
	}
	if err := claim.Execute(t.Context(), driver); err == nil {
		t.Fatal("ignored repository recovery state")
	}
}

const checkoutOrigin = "https://github.com/acme/test-app.git"

func checkoutGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.CommandContext(t.Context(), "git", args...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + dir, "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull, "GIT_ALLOW_PROTOCOL=file"}
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("fixture git %s: %v, %s", args[0], err, out)
	}
	return strings.TrimSpace(string(out))
}

func writeCheckoutFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
}

func fixturePublishedHead(source string) func(context.Context, string) (string, error) {
	return func(ctx context.Context, repository string) (string, error) {
		if repository != "acme/test-app" {
			return "", errors.New("wrong repository")
		}
		head, err := checkoutObject(ctx, filepath.Join(source, ".hypervibe"), "rev-parse", "--verify", "HEAD")
		return strings.TrimSpace(string(head)), err
	}
}

func exportCheckout(t *testing.T, f *applyFixture, staged bool) CheckoutVolume {
	t.Helper()
	return cloneVolumeCheckout(t, f, staged, false)
}

func cloneVolumeCheckout(t *testing.T, f *applyFixture, staged, empty bool) CheckoutVolume {
	t.Helper()
	checkoutGit(t, f.dir, "init", "-q", "source")
	source := filepath.Join(f.dir, "source")
	checkoutGit(t, source, "remote", "add", "origin", checkoutOrigin)
	f.edit(t, "hypervibe.db", "UPDATE projects SET git_remote_url=? WHERE id=?", checkoutOrigin, f.ProjectID)
	var exported storedVolume
	f.typescript(t, map[string]any{"operation": "exportVolume", "id": f.First, "empty": empty}, &exported)
	if (exported.Web.Identity.State == "") != empty {
		t.Fatal("unexpected exported disk state")
	}
	writeCheckoutFile(t, filepath.Join(source, ".hypervibe", "spec.json"), []byte(`{"version":1,"project":"test-app","environmentNames":{"staging":"preview"},"environments":{"staging":{"hosting":{"provider":"fixture"},"services":{"web":{"volume":{"mountPath":"/data"}}}}}}`))
	checkoutGit(t, source, "add", "--", ".hypervibe")
	checkoutGit(t, source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Synthetic export")
	q := CheckoutVolume{Project: "test-app", Environment: "staging", Service: "web", AccountID: "account", Repository: "acme/test-app", Commit: checkoutGit(t, source, "rev-parse", "HEAD"),
		PublishedHead: fixturePublishedHead(source),
		Target:        planner.VolumeTarget{Provider: "fixture", ProjectID: "native-project", EnvironmentID: "staging", ServiceID: "service-1", MountPath: "/data"}}
	if staged {
		q.Components = []planner.VolumeComponent{
			{Key: "filesystem", Description: "filesystem", DependsOn: []string{}, Operation: planner.CreateVolume, Billable: new(true)},
			{Key: "network", Description: "network", DependsOn: []string{}, Operation: planner.CreateVolume, Billable: new(true)},
			{Key: "attachment", Description: "Attach disk", DependsOn: []string{"filesystem", "network"}, Operation: planner.UpdateVolume, Billable: new(false)},
		}
	}
	fresh := t.TempDir()
	checkoutGit(t, fresh, "clone", "-q", "--local", "--no-hardlinks", source, "app")
	app := filepath.Join(fresh, "app")
	checkoutGit(t, app, "remote", "set-url", "origin", "git@github.com:acme/test-app.git")
	t.Chdir(app)
	t.Setenv("HYPERVIBE_DATA_DIR", filepath.Join(fresh, "profile"))
	t.Setenv("HYPERVIBE_DISABLE_REPO_SPEC", "0")
	return q
}

func stagedCheckout(t *testing.T) (*applyFixture, CheckoutVolume) {
	t.Helper()
	f := newBrowserFixture(t, "scoped")
	var prior struct{ ID string }
	f.typescript(t, map[string]string{"operation": "interruptedComponents", "id": f.Staged}, &prior)
	return f, exportCheckout(t, f, true)
}

func checkoutDecisions(t *testing.T, q CheckoutVolume, want ...string) {
	t.Helper()
	var observations []string
	observe := func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
		observations = append(observations, target.Component+"="+id)
		return observeDisk(ctx, target, id)
	}
	plan, err := NewReader().PlanCheckoutVolume(t.Context(), q, observe)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, step := range plan.Steps() {
		a, ok := step.Decision.Action()
		if !ok {
			got = append(got, "blocked")
			continue
		}
		got = append(got, a.Target.Component+"="+a.ExternalID+" "+string(a.Operation))
	}
	if !slices.Equal(got, want) {
		t.Fatalf("observed %v, decisions %v, wanted %v", observations, got, want)
	}
}

func TestCheckoutVolumeFreshClone(t *testing.T) {
	_, q := stagedCheckout(t)
	checkoutDecisions(t, q, "filesystem=disk-1 noop", "network=net-1 finalize")
	if _, err := os.Stat(os.Getenv("HYPERVIBE_DATA_DIR")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("created local profile: %v", err)
	}
	if changes := checkoutGit(t, ".", "status", "--porcelain"); changes != "" {
		t.Fatalf("checkout changed: %s", changes)
	}
}

func TestCheckoutVolumeSingleDisk(t *testing.T) {
	for _, state := range []planner.BindingState{planner.Bound, planner.Identified, planner.Creating} {
		t.Run(string(state), func(t *testing.T) {
			f := newBrowserFixture(t, "scoped")
			claim := f.executionClaim(t, f.First, "")
			driver := testDriver()
			driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
				switch state {
				case planner.Creating:
					return VolumeWrite{}, context.DeadlineExceeded
				case planner.Identified:
					return change.Attempt().Acknowledged("disk-1"), context.DeadlineExceeded
				default:
					return change.Attempt().Acknowledged("disk-1"), nil
				}
			}
			if err := claim.Execute(t.Context(), driver); (err == nil) != (state == planner.Bound) {
				t.Fatalf("unexpected attempt: %v", err)
			}
			if err := f.db.Close(); err != nil {
				t.Fatal(err)
			}
			q := exportCheckout(t, f, false)
			switch state {
			case planner.Bound:
				checkoutDecisions(t, q, "=disk-1 noop")
			case planner.Identified:
				checkoutDecisions(t, q, "=disk-1 finalize")
			case planner.Creating:
				checkoutDecisions(t, q, "blocked")
			}
			// Even positive absence cannot replace an exported disk.
			plan, err := NewReader().PlanCheckoutVolume(t.Context(), q, func(_ context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
				if id != "disk-1" {
					t.Fatalf("looked up unowned disk %q", id)
				}
				return target.Absent(), nil
			})
			if err != nil || len(plan.Steps()) != 1 || plan.Steps()[0].Decision.Blocker() == "" {
				t.Fatalf("replacement after absent read: %+v %v", plan, err)
			}
		})
	}
}

func rejectCheckout(t *testing.T, q CheckoutVolume) {
	t.Helper()
	plan, err := NewReader().PlanCheckoutVolume(t.Context(), q, func(context.Context, planner.VolumeTarget, string) (planner.VolumeObservation, error) {
		t.Fatal("invalid recovery evidence reached the driver")
		return planner.VolumeObservation{}, nil
	})
	if err == nil || len(plan.Steps()) != 0 || strings.Contains(err.Error(), "private-marker") {
		t.Fatalf("unsafe recovery: %+v %v", plan, err)
	}
}

func TestCheckoutVolumeScope(t *testing.T) {
	_, q := stagedCheckout(t)
	for name, edit := range map[string]func(*CheckoutVolume){
		"origin":                  func(q *CheckoutVolume) { q.Repository = "foreign/test-app" },
		"commit":                  func(q *CheckoutVolume) { q.Commit = strings.Repeat("0", 40) },
		"ref name":                func(q *CheckoutVolume) { q.Commit = "HEAD" },
		"project":                 func(q *CheckoutVolume) { q.Project = "another" },
		"display name":            func(q *CheckoutVolume) { q.Environment = "preview" },
		"provider":                func(q *CheckoutVolume) { q.Target.Provider = "different" },
		"native project":          func(q *CheckoutVolume) { q.Target.ProjectID = "foreign" },
		"native environment":      func(q *CheckoutVolume) { q.Target.EnvironmentID = "other" },
		"service":                 func(q *CheckoutVolume) { q.Target.ServiceID = "other" },
		"mount":                   func(q *CheckoutVolume) { q.Target.MountPath = "/another" },
		"account":                 func(q *CheckoutVolume) { q.AccountID = "other" },
		"unrepresented component": func(q *CheckoutVolume) { q.Components = q.Components[:1] },
		"whole disk":              func(q *CheckoutVolume) { q.Components = nil },
	} {
		t.Run(name, func(t *testing.T) { changed := q; edit(&changed); rejectCheckout(t, changed) })
	}
	for _, name := range []string{"bindings.json", "spec.json"} {
		path := filepath.Join(".hypervibe", name)
		original, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		writeCheckoutFile(t, path, append(original, ' '))
		rejectCheckout(t, q)
		writeCheckoutFile(t, path, original)
	}
	checkoutGit(t, ".", "remote", "set-url", "origin", "https://private-marker@github.com/acme/test-app.git")
	rejectCheckout(t, q)
}

func TestCheckoutVolumePreservesNewerLocalState(t *testing.T) {
	f, q := stagedCheckout(t)
	t.Setenv("HYPERVIBE_DATA_DIR", f.dir)
	update := func(expression string) {
		t.Helper()
		f.edit(t, "hypervibe.db", "UPDATE environments SET platform_bindings="+expression+" WHERE id=?", f.EnvironmentID)
	}
	update(`json_set(platform_bindings,'$.serviceVolumes.web.components.network.state','bound',
		'$.serviceVolumes.web.components.attachment',json('{"state":"identified","externalId":"link-1"}'))`)
	checkoutDecisions(t, q, "filesystem=disk-1 noop", "network=net-1 noop", "attachment=link-1 finalize")
	update("json_set(platform_bindings,'$.serviceVolumes.web.components.network.externalId','other')")
	rejectCheckout(t, q)
	update("json_set(platform_bindings,'$.serviceVolumes.web.components.network.externalId','net-1','$.serviceVolumes.web.components.attachment',json('{\"state\":\"creating\"}'))")
	checkoutDecisions(t, q, "filesystem=disk-1 noop", "network=net-1 noop", "blocked")
	f.edit(t, "hypervibe.db", "UPDATE projects SET git_remote_url='https://github.com/other/test-app.git'")
	rejectCheckout(t, q)
}

func TestCheckoutVolumeRejectsLateChanges(t *testing.T) {
	for _, source := range []string{"export", "local"} {
		t.Run(source, func(t *testing.T) {
			f, q := stagedCheckout(t)
			t.Setenv("HYPERVIBE_DATA_DIR", f.dir)
			plan, err := NewReader().PlanCheckoutVolume(t.Context(), q, func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
				if id == "net-1" {
					if source == "export" {
						writeCheckoutFile(t, ".hypervibe/bindings.json", []byte("{}"))
					} else {
						f.edit(t, "hypervibe.db", "UPDATE environments SET platform_bindings=json_set(platform_bindings,'$.serviceVolumes.web.components.network.state','bound') WHERE id=?", f.EnvironmentID)
					}
				}
				return observeDisk(ctx, target, id)
			})
			if err == nil || len(plan.Steps()) != 0 {
				t.Fatalf("released stale observation: %+v, %v", plan, err)
			}
		})
	}
}

func TestCheckoutVolumeRepositoryGuards(t *testing.T) {
	for _, source := range []string{"spec", "project", "sparse", "linked during observation"} {
		t.Run(source, func(t *testing.T) {
			f := newBrowserFixture(t, "scoped")
			claim := f.executionClaim(t, f.First, "")
			setRemote := func() {
				if _, err := f.db.Exec("UPDATE projects SET git_remote_url=?", checkoutOrigin); err != nil {
					t.Fatal(err)
				}
			}
			switch source {
			case "spec":
				if _, err := f.db.Exec("UPDATE project_specs SET document=json_set(document,'$.gitRemoteUrl',?)", checkoutOrigin); err != nil {
					t.Fatal(err)
				}
			case "project":
				setRemote()
			case "sparse":
				dir := t.TempDir()
				checkoutGit(t, dir, "init", "-q")
				if err := os.Mkdir(filepath.Join(dir, ".hypervibe"), 0700); err != nil {
					t.Fatal(err)
				}
				writeCheckoutFile(t, filepath.Join(dir, ".hypervibe", "bindings.json"), []byte(`{"version":1,"project":"test-app","environments":{"staging":{"platformBindings":{"serviceVolumes":{"web":{"provider":"fixture","target":{"projectId":"native-project","environmentId":"staging","serviceId":"service-1","mountPath":"/data","instanceScope":{"accountId":"account"}},"state":"creating"}}}}}}`))
				checkoutGit(t, dir, "add", "--", ".hypervibe")
				checkoutGit(t, dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Export volume intent")
				checkoutGit(t, dir, "sparse-checkout", "set", "--no-cone", "/src/")
				if _, err := os.Lstat(filepath.Join(dir, ".hypervibe")); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("sparse export still visible: %v", err)
				}
				t.Chdir(dir)
			}
			driver := testDriver()
			driver.Observe = func(ctx context.Context, target planner.VolumeTarget, id string) (planner.VolumeObservation, error) {
				if source == "linked during observation" {
					setRemote()
				}
				return observeDisk(ctx, target, id)
			}
			driver.WriteIfAbsent = func(_ context.Context, change VolumeChange) (VolumeWrite, error) {
				t.Fatal("repository-backed create reached driver")
				return VolumeWrite{}, nil
			}
			if err := claim.Execute(t.Context(), driver); err == nil {
				t.Fatal("ignored repository evidence")
			}
			f.checkSteps(t, claim.ID(), "failed", false)
		})
	}
}

func TestCheckoutVolumeDoesNotBypassLocalDamage(t *testing.T) {
	f, q := stagedCheckout(t)
	t.Setenv("HYPERVIBE_DATA_DIR", f.dir)
	var original string
	db := f.open(t)
	if err := db.QueryRow("SELECT platform_bindings FROM environments WHERE id=?", f.EnvironmentID).Scan(&original); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	for name, expr := range map[string]string{
		"null record":               "NULL",
		"invalid storage":           "CAST(platform_bindings AS BLOB)",
		"unresolved local dispatch": `json_set(platform_bindings,'$.serviceVolumes.web.components.network',json('{"state":"creating"}'))`,
		"corrupt component":         `json_set(platform_bindings,'$.serviceVolumes.web.components.network',json('{"state":"identified"}'))`,
	} {
		t.Run(name, func(t *testing.T) {
			f.edit(t, "hypervibe.db", "UPDATE environments SET platform_bindings="+expr+" WHERE id=?", f.EnvironmentID)
			t.Cleanup(func() {
				f.edit(t, "hypervibe.db", "UPDATE environments SET platform_bindings=? WHERE id=?", original, f.EnvironmentID)
			})
			rejectCheckout(t, q)
		})
	}
}
