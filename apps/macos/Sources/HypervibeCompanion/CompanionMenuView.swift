import AppKit
import HypervibeCompanionCore
import SwiftUI

struct CompanionMenuView: View {
    @ObservedObject var model: CompanionAppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        VStack(spacing: 0) {
            header
            if let loadError = model.loadError {
                ContentUnavailableView(
                    "Companion data unavailable",
                    systemImage: "exclamationmark.triangle",
                    description: Text(loadError)
                )
            } else if model.projects.isEmpty {
                emptyState
            } else if let project = model.selectedProject {
                overview(project)
            }
            Divider()
            footer
        }
        .frame(width: 370)
        .fixedSize(horizontal: false, vertical: true)
        .background(CompanionColor.menu)
        .task {
            await model.loadIfNeeded()
            await model.checkForCompanionUpdate()
        }
        .onChange(of: model.selectedProjectID, initial: true) {
            Task { await model.refreshSelectedProjectIfStale() }
        }
    }

    private var isRefreshing: Bool {
        model.selectedProject.map { model.refreshingProjectIDs.contains($0.id) } == true
    }

    private var header: some View {
        HStack(spacing: 12) {
            HStack(spacing: 0) {
                RocketIcon().frame(width: 17, height: 17).padding(.trailing, 6)
                Text("hyper").foregroundStyle(.primary)
                Text("vibe")
            }
            .font(.system(size: 14, weight: .bold, design: .monospaced))
            .foregroundStyle(CompanionColor.success)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Hypervibe")

            Spacer()
            Button {
                Task { await model.refreshSelectedProject() }
            } label: {
                Image(systemName: "arrow.clockwise").frame(width: 20, height: 22)
            }
            .help("Refresh project")
            .accessibilityLabel("Refresh project")
            .disabled(model.selectedProject == nil || isRefreshing)

            SettingsLink {
                if case .available(let release) = model.companionUpdateState {
                    Label("Update \(release.version)", systemImage: "arrow.down.circle.fill")
                } else {
                    Image(systemName: "gearshape").frame(width: 20, height: 22)
                        .accessibilityLabel("Settings")
                }
            }
            .help("Settings and updates")

            Button {
                NSApplication.shared.terminate(nil)
            } label: {
                Image(systemName: "power").frame(width: 20, height: 22)
            }
            .help("Quit Hypervibe")
            .accessibilityLabel("Quit Hypervibe")
        }
        .buttonStyle(.borderless)
        .foregroundStyle(.secondary)
        .padding(.horizontal, 17)
        .padding(.vertical, 12)
    }

    @ViewBuilder
    private func overview(_ project: CompanionProject) -> some View {
        let snapshot = model.snapshots[project.id]
        let failed = model.refreshErrors[project.id] != nil
        let projects = model.projects.map { (project: $0, level: model.status(for: $0).level) }
        let troubled = projects.filter { $0.level >= .attention }.count
        let unchecked = projects.filter { $0.level == .unknown }.count
        VStack(alignment: .leading, spacing: 5) {
            ProjectMenu(
                projects: projects, selected: project, selection: $model.selectedProjectID,
                addProject: showProjectSetup
            )
            HStack {
                if isRefreshing {
                    ProgressView().controlSize(.mini)
                    Text("Checking now…")
                } else if let snapshot {
                    if failed {
                        Text("Last successful check \(snapshot.generatedAt, style: .relative) ago")
                    } else {
                        Text("Checked \(snapshot.generatedAt, style: .relative) ago")
                    }
                }
                Spacer(minLength: 2)
                if projects.count > 1 {
                    if troubled > 0 {
                        Text("\(troubled) of \(projects.count) need attention")
                            .foregroundStyle(CompanionColor.warning)
                    } else if unchecked > 0 {
                        Text("\(unchecked) not fully checked")
                    }
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)

            if !failed, snapshot == nil, project.readiness == .uninitialized {
                let status = model.status(for: project)
                Text(status.headline).font(.headline)
                if let detail = status.detail {
                    Text(detail).foregroundStyle(.secondary)
                }
                CopyPromptButton(prompt: ChatPrompts.starter, title: "Copy starter prompt")
                    .id(project.id)
            } else if failed || (snapshot?.environments ?? []).isEmpty {
                let status = model.status(for: project)
                Button { showDetails(project) } label: {
                    HStack {
                        Image(systemName: status.level.systemImage)
                        Text(status.headline).fontWeight(.semibold)
                        Spacer(minLength: 2)
                        Text("Show details").font(.caption)
                        Image(systemName: "chevron.right").font(.caption)
                    }
                    .padding(10)
                    .background(status.level.color.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
                    .foregroundStyle(status.level.color)
                }
                .buttonStyle(.plain)
                .clickTargetCursor()
                .padding(.top, 7)
            }

            if let snapshot {
                let ordered = snapshot.orderedEnvironments
                let rows = VStack(spacing: 0) {
                    ForEach(ordered) { environment in
                        if environment.id != ordered.first?.id { Divider() }
                        row(environment, project: project, failed: failed)
                    }
                }
                if ordered.count > 4 {
                    ScrollView { rows }.frame(height: 170)
                } else {
                    rows.padding(.top, 6)
                }
            }
        }
        .padding(.horizontal, 18)
        .padding(.bottom, 12)

        if failed || snapshot != nil {
            Divider()
            VStack(alignment: .leading, spacing: 10) {
                Text("Recent activity").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
                if let activity = model.activity[project.id], !failed {
                    ActivityList(activity: activity, limit: 3).lineLimit(1)
                } else {
                    Text(isRefreshing ? "Checking activity…" : "Activity unavailable")
                        .font(.callout).foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 18)
            .padding(.vertical, 14)
        }
    }

    private func row(_ environment: EnvironmentSnapshot, project: CompanionProject, failed: Bool) -> some View {
        let state = EnvironmentStatus.evaluate(environment, projectName: project.displayName, refreshFailed: failed)
        let level: StatusLevel = isRefreshing ? .unknown : state.level
        let label = state.label == "Live" ? "Web live" : state.label
        return HStack(spacing: 10) {
            Button {
                model.selectedEnvironments[project.id.uuidString] = environment.name
                showDetails(project)
            } label: {
                HStack(spacing: 9) {
                    Image(systemName: level.systemImage)
                        .foregroundStyle(level.color)
                        .frame(width: 17)
                    Text(environment.name).font(.body.weight(.semibold)).truncationMode(.middle)
                    Spacer(minLength: 0)
                    if level == .good, let check = environment.appCheck {
                        Text("\(check.latencyMs) ms")
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(.secondary)
                    }
                    Text(isRefreshing ? "Checking…" : label)
                        .font(.callout.weight(.medium))
                        .foregroundStyle(level.color)
                        .layoutPriority(1)
                }
                .lineLimit(1)
                .frame(minHeight: 40)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("Show details for \(environment.name)")
            .clickTargetCursor()
            if let url = environment.appURL {
                Link(destination: url) {
                    Image(systemName: "arrow.up.right.square").frame(width: 20, height: 28)
                }
                .foregroundStyle(.secondary)
                .accessibilityLabel("Open \(environment.name) website")
                .help("Open \(url.host() ?? environment.name)")
                .clickTargetCursor()
            }
        }
    }

    private var footer: some View {
        HStack(spacing: 10) {
            if let project = model.selectedProject {
                Button("Project Details…") { showDetails(project) }
                    .buttonStyle(MenuAction(icon: "folder"))
            }
            Button("Cloud Accounts…") {
                let menuPanel = NSApplication.shared.keyWindow
                openWindow(id: "cloud-accounts", value: "local")
                menuPanel?.orderOut(nil)
            }
            .buttonStyle(MenuAction(icon: "cloud"))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }

    private func showDetails(_ project: CompanionProject) {
        let menuPanel = NSApplication.shared.keyWindow
        openWindow(id: "project-details", value: project.id)
        menuPanel?.orderOut(nil)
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

    private func showProjectSetup() {
        let menuPanel = NSApplication.shared.keyWindow
        openWindow(id: "project-setup", value: "add-project")
        menuPanel?.orderOut(nil)
    }
}

private struct MenuAction: ButtonStyle {
    let icon: String

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 7) {
            Image(systemName: icon).foregroundStyle(.secondary)
            configuration.label.font(.body.weight(.medium))
        }
        .frame(maxWidth: .infinity, minHeight: 34)
        .background(Color.primary.opacity(configuration.isPressed ? 0.12 : 0.05), in: RoundedRectangle(cornerRadius: 8))
        .contentShape(Rectangle())
        .clickTargetCursor()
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
            HStack(spacing: 8) {
                Text(selected.displayName)
                    .font(.system(size: 19, weight: .semibold))
                    .lineLimit(1)
                    .truncationMode(.middle)
                Image(systemName: "chevron.down").font(.caption).foregroundStyle(.secondary)
            }
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .frame(maxWidth: .infinity, alignment: .leading)
        .help("Switch project or add another")
        .accessibilityLabel("Project: \(selected.displayName)")
        .clickTargetCursor()
    }
}
