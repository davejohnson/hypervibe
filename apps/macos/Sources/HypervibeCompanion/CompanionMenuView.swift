import AppKit
import HypervibeCompanionCore
import SwiftUI

struct CompanionMenuView: View {
    @ObservedObject var model: CompanionAppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()

            Group {
                if let loadError = model.loadError {
                    ContentUnavailableView(
                        "Companion data unavailable",
                        systemImage: "exclamationmark.triangle",
                        description: Text(loadError)
                    )
                } else if model.projects.isEmpty {
                    emptyState
                } else if let project = model.selectedProject {
                    ProjectDashboardView(
                        project: project,
                        status: model.status(for: project),
                        snapshot: model.selectedSnapshot,
                        connections: model.selectedConnections,
                        activity: model.activity[project.id],
                        loadUsage: { try await model.actionsUsage(for: project) },
                        refreshError: model.refreshErrors[project.id],
                        selectedEnvironment: Binding(
                            get: { model.selectedEnvironments[project.id.uuidString] },
                            set: { model.selectedEnvironments[project.id.uuidString] = $0 }
                        )
                    )
                    .id(project.id)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            Divider()
            footer
        }
        .frame(width: 460, height: 590)
        .task {
            await model.loadIfNeeded()
            await model.checkForCompanionUpdate()
        }
        .onAppear {
            Task { await model.refreshSelectedProjectIfStale() }
        }
    }

    private var header: some View {
        HStack(spacing: 10) {
            RocketIcon()
                .frame(width: 20, height: 20)
                .foregroundStyle(.secondary)

            if let project = model.selectedProject {
                ProjectMenu(
                    projects: model.projects.map { ($0, model.status(for: $0).level) },
                    selected: project,
                    selection: $model.selectedProjectID,
                    addProject: showProjectSetup
                )
            } else {
                Text("Hypervibe")
                    .font(.headline)
            }

            Spacer()

            if model.projects.count > 1 {
                let troubled = model.projects.filter {
                    model.status(for: $0).level >= .attention
                }.count
                let unchecked = model.projects.filter { model.status(for: $0).level == .unknown }.count
                Text(troubled > 0 ? "\(troubled) of \(model.projects.count) need attention"
                    : unchecked > 0 ? "\(unchecked) not fully checked" : "All \(model.projects.count) projects OK")
                    .font(.caption)
                    .foregroundStyle(troubled == 0 ? Color.secondary : CompanionColor.warning)
            }

            accountsBeforeDashboard
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
    }

    @ViewBuilder
    private var accountsBeforeDashboard: some View {
        if model.selectedSnapshot == nil {
            Button("Cloud Accounts…") {
                let menuPanel = NSApplication.shared.keyWindow
                openWindow(id: "cloud-accounts", value: "local")
                menuPanel?.orderOut(nil)
            }
            .fixedSize()
            .clickTargetCursor()
        }
    }

    private var emptyState: some View {
        ContentUnavailableView {
            Label("No projects yet", systemImage: "shippingbox")
        } description: {
            Text("Add your project folder and Hypervibe will keep an eye on it from here.")
        } actions: {
            Button("Add Project…") {
                showProjectSetup()
            }
            .buttonStyle(.borderedProminent)
            .clickTargetCursor()
        }
    }

    private var footer: some View {
        let isRefreshing = model.selectedProject.map {
            model.refreshingProjectIDs.contains($0.id)
        } == true
        return HStack {
            Button {
                Task {
                    await model.refreshSelectedProject()
                }
            } label: {
                Label("Refresh", systemImage: "arrow.clockwise")
            }
            .clickTargetCursor()
            .disabled(model.selectedProject == nil || isRefreshing)

            if isRefreshing {
                ProgressView()
                    .controlSize(.mini)
                Text("Checking now…")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else if let snapshot = model.selectedSnapshot {
                Text("Checked \(snapshot.generatedAt.formatted(.relative(presentation: .named)))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Spacer()

            if case .available(let release) = model.companionUpdateState {
                SettingsLink {
                    Label("Update \(release.version)", systemImage: "arrow.down.circle.fill")
                }
                .help("Restart and update Hypervibe")
                .clickTargetCursor()
            } else {
                SettingsLink {
                    Image(systemName: "gearshape")
                }
                .help("Settings")
                .clickTargetCursor()
            }

            Button("Quit") {
                NSApplication.shared.terminate(nil)
            }
            .help("Quit Hypervibe")
            .clickTargetCursor()
        }
        .labelStyle(.titleAndIcon)
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
    }

    private func showProjectSetup() {
        let menuPanel = NSApplication.shared.keyWindow
        openWindow(id: "project-setup", value: "add-project")
        menuPanel?.orderOut(nil)
    }
}

/// The project's name is the control: click it to switch project or add one.
struct ProjectMenu: View {
    let projects: [(project: CompanionProject, level: StatusLevel)]
    let selected: CompanionProject
    @Binding var selection: UUID?
    let addProject: () -> Void

    var body: some View {
        Menu {
            Picker("Project", selection: $selection) {
                ForEach(projects, id: \.project.id) { entry in
                    Label(entry.project.displayName, systemImage: entry.level.systemImage)
                        .tag(Optional(entry.project.id))
                }
            }
            .pickerStyle(.inline)
            .labelsHidden()
            Divider()
            Button("Add Project…", action: addProject)
        } label: {
            Text(selected.displayName)
                .font(.headline)
                .lineLimit(1)
        }
        .menuStyle(.borderlessButton)
        .frame(maxWidth: 180, alignment: .leading)
        .help("Switch project or add another")
        .accessibilityLabel("Project: \(selected.displayName)")
        .clickTargetCursor()
    }
}
