//go:build linux || darwin

// Package opentofu reads private plans in a workspace prepared by the engine.
package opentofu

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"syscall"
	"time"

	"github.com/davejohnson/hypervibe/go/internal/planner/serviceplan"
)

// Workspace must come from the trusted installer and provider initialization.
// Neither path comes from the plan, the checkout or the agent's request.
type Workspace struct {
	Binary, Directory string
}

var localPassphrase = regexp.MustCompile(`^[A-Za-z0-9_-]{32,}$`)

// CloudRunInspector borrows the selected local state's passphrase. The
// profile owner resolves it. Never inherit encryption settings from the shell.
func (w Workspace) CloudRunInspector(passphrase string) serviceplan.InspectCloudRun {
	return func(ctx context.Context, scope serviceplan.CloudRunScope, plan []byte) (*serviceplan.Inspection, error) {
		if !localPassphrase.MatchString(passphrase) {
			return nil, errors.New("invalid OpenTofu state passphrase")
		}
		return w.inspect(ctx, scope, plan, passphrase)
	}
}

func (w Workspace) inspect(ctx context.Context, scope serviceplan.CloudRunScope, plan []byte, passphrase string) (parsed *serviceplan.Inspection, err error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	info, err := os.Lstat(w.Directory)
	if err != nil || !info.IsDir() || info.Mode().Perm()&0077 != 0 ||
		!filepath.IsAbs(w.Binary) || !filepath.IsAbs(w.Directory) || len(plan) == 0 || len(plan) > 32<<20 {
		return nil, errors.New("invalid private OpenTofu workspace or plan")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	dir, err := os.MkdirTemp("", "hv-inspect-")
	if err != nil {
		return nil, errors.New("cannot create private inspection directory")
	}
	defer func() {
		if os.RemoveAll(dir) != nil {
			parsed, err = nil, errors.New("cannot remove private inspection files")
		}
	}()
	version, err := w.run(ctx, dir, "", "version", "-json")
	if err != nil {
		return nil, err
	}
	var pins struct {
		Version   string            `json:"terraform_version"`
		Providers map[string]string `json:"provider_selections"`
	}
	if json.Unmarshal(version, &pins) != nil || pins.Version != serviceplan.EngineVersion ||
		len(pins.Providers) != 1 || pins.Providers[google] != serviceplan.GoogleVersion {
		return nil, errors.New("unexpected OpenTofu or Google provider version")
	}

	// Never reopen the saved path after verifying its digest.
	file := filepath.Join(dir, "reviewed.tfplan")
	if !filepath.IsAbs(file) || os.WriteFile(file, plan, 0600) != nil {
		return nil, errors.New("cannot stage verified OpenTofu plan")
	}
	// OpenTofu enforces the same local plan and state policy as workspace.ts.
	encryption := fmt.Sprintf(`key_provider "pbkdf2" "hypervibe" { passphrase = "%s" }
method "aes_gcm" "hypervibe" { keys = key_provider.pbkdf2.hypervibe }
state {
  method = method.aes_gcm.hypervibe
  enforced = true
}
plan {
  method = method.aes_gcm.hypervibe
  enforced = true
}`, passphrase)
	shown, err := w.run(ctx, dir, encryption, "show", "-json", "-no-color", file)
	if err != nil {
		return nil, err
	}
	defer clear(shown)
	parsed, err = parseCloudRun(scope, shown)
	if err != nil || ctx.Err() != nil {
		return nil, errors.New("cannot verify Cloud Run plan output")
	}
	return parsed, nil
}

// OpenTofu may start a provider process. Stop the group on cancellation and
// bound both output and how long inherited pipe handles can hold up the caller.
func (w Workspace) run(ctx context.Context, dir, encryption string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, w.Binary, args...)
	cmd.Dir = w.Directory
	cmd.Env = []string{"HOME=" + dir, "TMPDIR=" + dir, "TF_IN_AUTOMATION=1", "TF_INPUT=0", "CHECKPOINT_DISABLE=1"}
	if encryption != "" {
		cmd.Env = append(cmd.Env, "TF_ENCRYPTION="+encryption)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = time.Second
	var output limitedOutput
	cmd.Stdout = &output
	if err := cmd.Run(); err != nil {
		clear(output)
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, errors.New("OpenTofu inspection failed")
	}
	return output, nil
}

type limitedOutput []byte

func (out *limitedOutput) Write(p []byte) (int, error) {
	if len(p) > 8<<20-len(*out) {
		return 0, errors.New("OpenTofu output exceeds inspection limit")
	}
	*out = append(*out, p...)
	return len(p), nil
}
