package main

import (
	"fmt"
	"path/filepath"
	"unsafe"

	"github.com/energye/systray"
	"golang.org/x/sys/windows"
)

// The portable preview has neither an App Installer subscription nor a
// startup task. A folder name alone doesn't establish a package identity.
func packaged() (bool, error) {
	var size uint32
	proc := windows.NewLazySystemDLL("kernel32.dll").NewProc("GetCurrentPackageFullName")
	if err := proc.Find(); err != nil {
		return false, fmt.Errorf("find package API: %w", err)
	}
	status, _, _ := proc.Call(uintptr(unsafe.Pointer(&size)), 0)
	switch windows.Errno(status) {
	case windows.ERROR_INSUFFICIENT_BUFFER:
		return true, nil
	case windows.APPMODEL_ERROR_NO_PACKAGE:
		return false, nil
	default:
		return false, fmt.Errorf("read Windows package identity: %w", windows.Errno(status))
	}
}

func installationSettings() {
	systray.AddMenuItem("Start with Windows…", "").Click(func() {
		if err := openItem("ms-settings:startupapps"); err != nil {
			showError("Open Windows Settings → Apps → Startup and turn Hypervibe on or off.")
		}
	})
	systray.AddMenuItem("About updates…", "").Click(func() {
		claudeInfo("Hypervibe updates", "Installed from Microsoft Store? Check for updates in the Store. Automatic updates follow your Store settings.\n\nInstalled with Hypervibe.appinstaller? Windows checks automatically. Quit and reopen Hypervibe to finish a pending update.\n\nClaude keeps its own copy. To update it, choose Claude Desktop settings → Connect or update… from the rocket menu.")
	})
}

// WindowsApps isn't normally browsable. Give Claude and the file picker a
// complete copy outside the versioned install directory, only on request.
func extensionFolder(root string, installed bool) (string, error) {
	if !installed {
		return root, nil
	}
	// Give Claude the physical path. A virtualized AppData path can name a
	// different file when opened by a process outside the package.
	base, err := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, windows.KF_FLAG_FORCE_APP_DATA_REDIRECTION|windows.KF_FLAG_CREATE)
	if err != nil {
		return "", fmt.Errorf("find Windows app data: %w", err)
	}
	dest := filepath.Join(base, "Claude")
	if err := exportExtension(root, dest); err != nil {
		return "", err
	}
	return dest, nil
}
