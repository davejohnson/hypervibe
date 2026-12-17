package main

import (
	"errors"
	"os"
	"path/filepath"

	"github.com/energye/systray"
	"github.com/ncruces/zenity"
	"golang.org/x/sys/windows"
)

const (
	claudeDownload = "https://claude.com/download"
	extensions     = "In Claude, open Settings → Desktop app → Manage next to Extensions. In older versions, open Settings → Extensions."
	checkClaude    = "In a new Claude chat, click + → Connectors and look for Hypervibe. Try asking “Use Hypervibe to list the hosting providers it supports. Don’t change anything.”\n\nMissing? Check that Hypervibe is enabled in Claude’s extension settings. If the app folder has moved, choose it again or clear the field, then restart Claude."
)

func openItem(path string) error {
	target, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	return windows.ShellExecute(0, nil, target, nil, nil, windows.SW_SHOWNORMAL)
}

func getClaude() {
	if err := openItem(claudeDownload); err != nil {
		showError("Open " + claudeDownload + " in your browser to get Claude Desktop.")
	}
}

func claudeInfo(title, text string) {
	if err := zenity.Info(text, zenity.Title(title)); err != nil && !errors.Is(err, zenity.ErrCanceled) {
		showError("Could not show Claude Desktop instructions.")
	}
}

func installFromFile(root string) {
	err := zenity.Question(extensions+"\n\nUnder Advanced settings → Extension Developer, choose Install Extension… and open Hypervibe.mcpb from the folder below. Choose Install, then check + → Connectors in a new chat.\n\n"+root,
		zenity.Title("Install Hypervibe in Claude Desktop"), zenity.OKLabel("Show folder"), zenity.CancelLabel("Close"))
	if err == nil {
		if err := openItem(root); err != nil {
			showError("Open this folder in File Explorer to find Hypervibe.mcpb.\n\n" + root)
		}
	} else if !errors.Is(err, zenity.ErrCanceled) {
		showError("Could not show the installation steps.")
	}
}

func connectClaude(root string, installed bool) {
	err := zenity.Question("Connect Hypervibe to Claude Desktop?\n\nChoose Install in Claude, then look for Hypervibe under + → Connectors in a new chat. You can choose your app folder later.\n\nSetup won’t deploy your app or add hosting charges. You can return anytime from the rocket near the clock → Claude Desktop settings.",
		zenity.Title("Hypervibe"), zenity.OKLabel("Connect"), zenity.ExtraButton("Get Claude"), zenity.CancelLabel("Later"))
	switch {
	case errors.Is(err, zenity.ErrCanceled):
		return
	case errors.Is(err, zenity.ErrExtraButton):
		getClaude()
		return
	case err != nil:
		showError("Could not open Claude Desktop setup. Try again from the rocket near the clock.")
		return
	}
	openExtension(root, installed, false)
}

func openExtension(root string, installed, manual bool) {
	folder, err := extensionFolder(root, installed)
	if err != nil {
		showError("Could not prepare the Claude extension. Check free space and access to your Windows profile, then try again from Claude Desktop settings.")
		return
	}
	bundle := filepath.Join(folder, extensionName)
	if info, err := os.Lstat(bundle); err != nil || !info.Mode().IsRegular() {
		showError("The Hypervibe extension is missing. Extract the entire Windows ZIP and open Hypervibe.exe from the extracted folder.")
		return
	}
	if manual {
		installFromFile(folder)
	} else if err := openItem(bundle); err != nil {
		installFromFile(folder)
	}
}

func claudeSettings(root string, installed bool) {
	settings := systray.AddMenuItem("Claude Desktop settings", "")
	var busy bool
	add := func(title string, action func()) {
		settings.AddSubMenuItem(title, "").Click(func() {
			// A Windows dialog can process another click while it is open.
			if busy {
				return
			}
			busy = true
			defer func() { busy = false }()
			action()
		})
	}
	add("Connect or update…", func() { connectClaude(root, installed) })
	add("How to check the connection…", func() { claudeInfo("Check the connection", checkClaude) })
	add("Change app or disconnect…", func() {
		claudeInfo("Manage Hypervibe in Claude", extensions+"\n\nSelect Hypervibe to change the app folder, disable the tools or remove the extension. Changing the rocket’s project won’t switch Claude. Check the app and environment in Claude before approving changes.")
	})
	add("Install from file…", func() { openExtension(root, installed, true) })
	add("Get Claude Desktop…", getClaude)
}
