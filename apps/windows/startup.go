package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// An empty project file means the welcome screen has been dismissed. Never
// replace a project, including one selected by another instance during setup.
func startup(config string, welcome func()) (string, error) {
	saved, err := os.ReadFile(config)
	if err == nil {
		return string(saved), nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("read project: %w", err)
	}
	welcome()
	if err := os.MkdirAll(filepath.Dir(config), 0700); err != nil {
		return "", fmt.Errorf("create settings directory: %w", err)
	}
	file, err := os.OpenFile(config, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if errors.Is(err, os.ErrExist) {
		saved, err := os.ReadFile(config)
		if err != nil {
			return "", fmt.Errorf("read new project: %w", err)
		}
		return string(saved), nil
	}
	if err != nil {
		return "", fmt.Errorf("save welcome choice: %w", err)
	}
	if err := file.Close(); err != nil {
		return "", fmt.Errorf("close settings: %w", err)
	}
	return "", nil
}
