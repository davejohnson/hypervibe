package main

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
)

const extensionName = "Hypervibe.mcpb"

func exportExtension(root, dest string) error {
	source, err := os.Open(filepath.Join(root, extensionName))
	if err != nil {
		return fmt.Errorf("open extension: %w", err)
	}
	defer source.Close()
	if err := os.MkdirAll(dest, 0700); err != nil {
		return fmt.Errorf("create extension folder: %w", err)
	}
	temp, err := os.CreateTemp(dest, "extension-*")
	if err != nil {
		return fmt.Errorf("stage extension: %w", err)
	}
	defer os.Remove(temp.Name())
	_, copyErr := io.Copy(temp, source)
	closeErr := temp.Close()
	if copyErr != nil {
		return fmt.Errorf("copy extension: %w", copyErr)
	}
	if closeErr != nil {
		return fmt.Errorf("close extension: %w", closeErr)
	}
	if err := os.Rename(temp.Name(), filepath.Join(dest, extensionName)); err != nil {
		return fmt.Errorf("publish extension: %w", err)
	}
	return nil
}
