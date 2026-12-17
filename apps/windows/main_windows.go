package main

import (
	"cmp"
	"context"
	_ "embed"
	"errors"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"

	"github.com/energye/systray"
	"github.com/ncruces/zenity"
)

//go:embed rocket.ico
var rocket []byte

func showError(message string) {
	if err := zenity.Error(message, zenity.Title("Hypervibe")); err != nil {
		log.Print("Cannot display Hypervibe error")
	}
}

func main() {
	exe, err := os.Executable()
	if err != nil {
		showError("Cannot locate the app. Rebuild Hypervibe and try again.")
		return
	}
	root := filepath.Dir(exe)
	dir, err := os.UserConfigDir()
	if err != nil {
		showError("Cannot open your Windows profile.")
		return
	}
	config := filepath.Join(dir, "Hypervibe", "project.txt")
	engine := client{node: filepath.Join(root, "node.exe"), entrypoint: filepath.Join(root, "server", "dist", "index.js"),
		configure: func(cmd *exec.Cmd) {
			cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000} // CREATE_NO_WINDOW
		}}
	for _, path := range []string{engine.node, engine.entrypoint} {
		if _, err := os.Stat(path); err != nil {
			showError("The app is incomplete. Keep Hypervibe.exe with node.exe and the server folder.")
			return
		}
	}
	installed, err := packaged()
	if err != nil {
		showError("Windows could not identify this installation. Open Hypervibe from Start or reopen your portable copy.")
		return
	}
	engine.folder, err = startup(config, func() { connectClaude(root, installed) })
	if err != nil {
		showError("Could not load or save your Hypervibe settings. You can still choose a project or connect Claude Desktop from the rocket near the clock.")
	}

	var checks refresh
	systray.Run(func() { tray(context.Background(), &checks, engine, config, installed) }, checks.stop)
}

func tray(ctx context.Context, checks *refresh, engine client, config string, installed bool) {
	systray.SetIcon(rocket)
	systray.SetTooltip("Hypervibe")
	systray.SetOnClick(func(menu systray.IMenu) {
		if err := menu.ShowMenu(); err != nil {
			showError("Could not open the Hypervibe menu. Right-click the rocket to try again.")
		}
	})
	project := systray.AddMenuItem("Choose project…", "")
	environments := systray.AddMenuItem("Environment", "")
	claudeSettings(filepath.Dir(engine.node), installed)
	if installed {
		installationSettings()
	}
	systray.AddSeparator()
	health := systray.AddMenuItem("Choose a project to see its status", "")
	hosting := systray.AddMenuItem("", "")
	account := systray.AddMenuItem("", "")
	signIn := systray.AddMenuItem("", "")
	deploy := systray.AddMenuItem("", "")
	merge := systray.AddMenuItem("", "")
	for _, row := range []*systray.MenuItem{health, hosting, account, deploy, merge} {
		row.Disable()
	}
	for _, row := range []*systray.MenuItem{environments, hosting, account, signIn, deploy, merge} {
		row.Hide()
	}
	systray.AddSeparator()
	reload := systray.AddMenuItem("Refresh", "")
	reload.Disable()
	systray.AddMenuItem("Quit Hypervibe", "").Click(systray.Quit)

	var last atomic.Pointer[menuState]
	var selected string
	var options []*systray.MenuItem
	var load func()
	load = func() {
		if !hasProject(engine.folder) {
			checks.stop()
			last.Store(nil)
			project.SetTitle("Choose project…")
			health.SetTitle("Choose a folder with a Hypervibe project")
			for _, row := range []*systray.MenuItem{environments, hosting, account, signIn, deploy, merge} {
				row.Hide()
			}
			systray.SetTooltip("Hypervibe · Project unavailable")
			return
		}
		folder := filepath.Base(engine.folder)
		checks.start(ctx, engine.call, selected, func(s menuState) {
			project.SetTitle("Project\t" + menuText(cmp.Or(s.Project, folder)) + "…")
			summary := s.Health
			if !s.Checked.IsZero() {
				summary += " · " + s.Checked.Format("Jan 2, 15:04")
			}
			health.SetTitle(menuText(summary))
			for row, text := range map[*systray.MenuItem]string{hosting: s.Hosting, account: s.Account, signIn: s.SignIn, deploy: s.Deploy, merge: s.Merge} {
				if text == "" {
					row.Hide()
				} else {
					row.SetTitle(menuText(text))
				}
			}
			if len(s.Choices) == 0 {
				environments.Hide()
			} else {
				environments.SetTitle("Environment\t" + menuText(cmp.Or(s.Target, "Choose…")))
				for len(options) < len(s.Choices) {
					index := len(options)
					item := environments.AddSubMenuItem("", "")
					item.Click(func() {
						current := last.Load()
						if current == nil || index >= len(current.Choices) {
							return
						}
						name := current.Choices[index]
						selected = cmp.Or(current.Keys[name], name)
						load()
					})
					options = append(options, item)
				}
				for i, item := range options {
					if i >= len(s.Choices) {
						item.Hide()
						continue
					}
					name := s.Choices[i]
					item.SetTitle(menuText(name))
					if name == s.Target {
						item.Check()
					} else {
						item.Uncheck()
					}
				}
			}
			last.Store(&s)
			if s.Checking {
				reload.Disable()
			} else {
				reload.Enable()
			}
			systray.SetTooltip(shortText(cmp.Or(s.Target, "Hypervibe") + " · " + summary))
		})
	}
	if engine.folder != "" {
		load()
	}
	reload.Click(load)
	var signingIn atomic.Bool
	signIn.Click(func() {
		current := last.Load()
		if current == nil || current.SignInTo == "" || !signingIn.CompareAndSwap(false, true) {
			return
		}
		action := "login"
		if current.Account != "" {
			action = "logout"
		} else {
			signIn.SetTitle("Finish in your browser…")
		}
		signIn.Disable()
		// The engine serves the sign-in page until the person finishes, so this must not hold the menu.
		go func() {
			defer signingIn.Store(false)
			var done struct{ Status string }
			if err := engine.call(ctx, "connections", map[string]any{"action": action, "project": current.Project, "provider": current.SignInTo}, &done); err != nil {
				showError("Hypervibe could not finish that. Choose Refresh and try again.")
			}
			signIn.Enable()
			load()
		}()
	})
	var choosing bool
	project.Click(func() {
		// Windows pumps menu events even while a modal picker is open.
		if choosing {
			return
		}
		choosing = true
		defer func() { choosing = false }()
		if folder := chooseProject(config); folder != "" {
			engine.folder = folder
			selected = ""
			load()
		}
	})
}

func chooseProject(config string) string {
	folder, err := zenity.SelectFile(zenity.Title("Choose a Hypervibe project"), zenity.Directory())
	if errors.Is(err, zenity.ErrCanceled) {
		return ""
	}
	if err != nil {
		showError("Could not open the Windows folder picker.")
		return ""
	}
	if !hasProject(folder) {
		showError("Choose the project folder containing .hypervibe/spec.json.")
		return ""
	}
	if err := os.MkdirAll(filepath.Dir(config), 0700); err != nil {
		showError("Cannot create the Hypervibe settings folder.")
		return ""
	}
	if err := os.WriteFile(config, []byte(folder), 0600); err != nil {
		showError("Cannot save the selected project in your Windows profile.")
		return ""
	}
	return folder
}

func shortText(text string) string {
	runes := []rune(strings.Join(strings.Fields(strings.ReplaceAll(text, "\x00", "")), " "))
	if len(runes) > 52 {
		return string(runes[:51]) + "…"
	}
	return string(runes)
}

func menuText(text string) string { return strings.ReplaceAll(shortText(text), "&", "&&") }
