package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

type client struct {
	node, entrypoint, folder string
	configure                func(*exec.Cmd)
}

func (c client) call(ctx context.Context, name string, input map[string]any, data any) error {
	payload, err := json.Marshal(input)
	if err != nil {
		return fmt.Errorf("encode %s input: %w", name, err)
	}
	limit := 15 * time.Second
	// A sign-in lasts as long as the person takes in the browser; the engine gives up after five minutes.
	if input["action"] == "login" {
		limit = 6 * time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	args := append([]string{c.entrypoint}, strings.Fields(name)...)
	cmd := exec.CommandContext(ctx, c.node, append(args, "--input", "-", "--json", "--non-interactive")...)
	cmd.Dir = c.folder
	cmd.WaitDelay = time.Second
	cmd.Stdin = bytes.NewReader(payload)
	if c.configure != nil {
		c.configure(cmd)
	}
	output, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("run %s: %w", name, err)
	}
	var result struct {
		OK   bool
		Data json.RawMessage
	}
	if err := json.Unmarshal(output, &result); err != nil {
		return fmt.Errorf("decode %s: %w", name, err)
	}
	if !result.OK || len(result.Data) == 0 || bytes.Equal(result.Data, []byte("null")) {
		return errors.New("command returned no usable data")
	}
	if err := json.Unmarshal(result.Data, data); err != nil {
		return fmt.Errorf("decode %s data: %w", name, err)
	}
	// Git discovery can walk up from a nested folder into a different project.
	if spec, ok := data.(*projectSpec); ok {
		expected := filepath.Join(c.folder, ".hypervibe", "spec.json")
		if rel, err := filepath.Rel(expected, spec.SpecSource.Path); err != nil || rel != "." {
			return errors.New("repository root differs from the selected folder")
		}
	}
	return nil
}

func hasProject(folder string) bool {
	if !filepath.IsAbs(folder) {
		return false
	}
	info, err := os.Stat(filepath.Join(folder, ".hypervibe", "spec.json"))
	return err == nil && info.Mode().IsRegular()
}
