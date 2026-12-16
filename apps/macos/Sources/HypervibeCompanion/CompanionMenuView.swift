import AppKit
import HypervibeCompanionCore
import SwiftUI

struct CompanionMenuView: View {
    @ObservedObject var model: CompanionAppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 12) {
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
                projectActions
            }
            .padding(14)
            Divider()
            footer
        }
        .frame(width: 360)
        .fixedSize(horizontal: false, vertical: true)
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
        HStack(spacing: 8) {
            if let project = model.selectedProject {
                ProjectMenu(
                    projects: model.projects.map { ($0, model.status(for: $0).level) },
                    selected: project, selection: $model.selectedProjectID, addProject: showProjectSetup
                )
                if let snapshot = model.snapshot(for: project.id), !snapshot.environments.isEmpty {
                    EnvironmentPicker(model: model, snapshot: snapshot)
                        .frame(maxWidth: 128)
                }
            } else {
                Text("Hypervibe").font(.headline)
                Spacer()
            }
        }
    }

    @ViewBuilder
    private func overview(_ project: CompanionProject) -> some View {
        let snapshot = model.snapshot(for: project.id)
        let status = model.status(for: project)
        if model.refreshErrors[project.id] != nil {
            HStack(spacing: 8) {
                HStack(spacing: 8) {
                    Image(systemName: "clock.badge.exclamationmark")
                        .foregroundStyle(CompanionColor.warning)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(isRefreshing ? "Checking…" : "Refresh failed").font(.headline)
                        if let previous = model.snapshots[project.id] {
                            Text("Last refresh \(previous.generatedAt, style: .relative) ago")
                                .font(.callout).foregroundStyle(.secondary)
                        }
                    }
                }
                .accessibilityElement(children: .combine)
                .help("\(status.headline). Open Project Details for troubleshooting.")
                .accessibilityHint(Text(status.headline))
                Spacer()
                refreshButton(retry: true)
            }
        } else if let environment = model.environment(for: project.id) {
            health(project, environment)
            Divider()
            let activity = model.activity[project.id]
            let deploy = activity?.events.first { $0.status != nil }
            let merge = activity?.events.first { $0.status == nil }
            VStack(spacing: 0) {
                eventRow("Latest deploy", icon: "shippingbox", event: deploy,
                         unavailable: activity?.unavailable.contains { $0 != "Pull requests" } == true)
                if snapshot?.github != nil || merge != nil || activity?.tests != nil || activity?.unavailable.contains("GitHub activity") == true {
                    if let tests = activity?.tests, !tests.isEmpty {
                        ForEach(tests) { group in
                            if let run = group.summary { testRow(group.title, run: run) }
                        }
                    } else {
                        eventRow("GitHub tests", icon: "checkmark.circle", event: nil, unavailable: activity?.tests == nil)
                    }
                    eventRow("Latest merge", icon: "arrow.triangle.branch", event: merge,
                             unavailable: activity?.unavailable.contains { $0 == "GitHub activity" || $0 == "Pull requests" } == true)
                }
            }
            integrations(environment, project: project)
        } else if project.readiness == .uninitialized {
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(status.headline).font(.headline)
                    Spacer()
                    refreshButton()
                }
                if let detail = status.detail { Text(detail).foregroundStyle(.secondary) }
                CopyPromptButton(prompt: ChatPrompts.starter, title: "Copy starter prompt").id(project.id)
            }
        } else {
            HStack {
                if let snapshot {
                    Text(snapshot.environments.isEmpty ? "No environments enabled" : "Choose an environment to check.")
                } else {
                    Text(isRefreshing ? "Reading project…" : status.headline)
                }
                Spacer()
                refreshButton()
            }
            .foregroundStyle(.secondary)
        }
    }

    private func refreshButton(retry: Bool = false) -> some View {
        Button {
            Task { await model.refreshSelectedProject() }
        } label: {
            if retry {
                Label("Retry", systemImage: "arrow.clockwise")
            } else {
                Image(systemName: "arrow.clockwise")
            }
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        .accessibilityLabel(retry ? "Retry check" : "Refresh project")
        .help(retry ? "Retry check" : "Refresh project")
        .disabled(isRefreshing)
    }

    private func health(_ project: CompanionProject, _ environment: EnvironmentSnapshot) -> some View {
        let state = EnvironmentStatus.evaluate(environment, projectName: project.displayName)
        let waiting = isRefreshing && (environment.observation?.health == .stale ||
            (environment.observation == nil && environment.publicEndpointHealth == nil))
        let title = waiting ? "Checking…" : (state.label == "Live" ? "Web responding" : state.label)
        return VStack(spacing: 6) {
            HStack(spacing: 8) {
                Circle().fill(waiting ? Color.secondary : state.level.color).frame(width: 7, height: 7)
                Text(title).font(.system(size: 15, weight: .semibold)).lineLimit(2)
                Spacer(minLength: 0)
                if let check = environment.appCheck {
                    Text("\(check.latencyMs) ms")
                        .font(.body.monospacedDigit()).foregroundStyle(.secondary)
                        .help("Last response from \(check.service)")
                }
            }
            HStack(spacing: 6) {
                if let url = environment.appURL, let host = url.host() {
                    Link(destination: url) {
                        HStack(spacing: 4) {
                            Text(host).truncationMode(.middle).lineLimit(1)
                            Image(systemName: "arrow.up.right").font(.caption)
                        }
                    }
                    .help(url.absoluteString)
                }
                Spacer(minLength: 0)
                if isRefreshing {
                    if !waiting { Text("Checking…") }
                } else if let snapshot = model.snapshots[project.id], let observation = environment.observation {
                    if observation.health == .stale {
                        Text("Last check \(snapshot.generatedAt, style: .relative) ago")
                    } else {
                        Text("Checked \(snapshot.generatedAt, style: .relative) ago")
                    }
                }
                refreshButton()
            }
            .font(.callout)
            .foregroundStyle(.secondary)
        }
        .padding(.horizontal, 3)
    }

    private func testRow(_ title: String, run: ProjectActivity.TestRun) -> some View {
        Link(destination: run.url) {
            HStack(spacing: 9) {
                Image(systemName: run.indicator.systemImage)
                    .foregroundStyle(run.indicator.color).frame(width: 16)
                Text(title).fontWeight(.medium).truncationMode(.middle)
                Spacer(minLength: 0)
                Text(run.label).font(.callout).layoutPriority(1)
                Image(systemName: "arrow.up.right").font(.caption).foregroundStyle(.secondary)
            }
            .lineLimit(1).frame(minHeight: 29).contentShape(Rectangle())
        }
        .buttonStyle(.plain).clickTargetCursor()
        .help("\(title) · Open \(run.workflow) in GitHub Actions")
    }

    private func eventRow(_ label: String, icon: String, event: ProjectActivity.Event?,
                          unavailable: Bool) -> some View {
        let row = HStack(spacing: 9) {
            rowLabel(label, icon: icon)
            Spacer(minLength: 0)
            Group {
                if let event, let run = event.status {
                    Text("\(run.rawValue.capitalized) · \(event.date, style: .relative) ago")
                } else if let event {
                    Text(event.title.replacingOccurrences(of: " merged", with: ""))
                } else {
                    Text(isRefreshing ? "Checking…" : (unavailable ? "Unavailable" : "None recent"))
                }
            }
            .font(.callout)
            .foregroundStyle(.secondary)
            if event?.url != nil {
                Image(systemName: "arrow.up.right").font(.caption).foregroundStyle(.secondary)
            }
        }
        .lineLimit(1)
        .frame(minHeight: 29)
        .contentShape(Rectangle())
        return Group {
            if let url = event?.url {
                Link(destination: url) { row }.buttonStyle(.plain).clickTargetCursor()
            } else {
                row
            }
        }
        .help(event?.title ?? label)
    }

    private func rowLabel(_ name: String, icon: String) -> some View {
        HStack(spacing: 9) {
            Image(systemName: icon).foregroundStyle(.secondary).frame(width: 16)
            Text(name).fontWeight(.medium).lineLimit(1)
        }
        .layoutPriority(1)
    }

    private func integrations(_ environment: EnvironmentSnapshot, project: CompanionProject) -> some View {
        let needs = model.connections[project.id]?.filter { $0.applies(to: environment) }
        let groups = Dictionary(grouping: needs ?? []) { ProviderLogo.displayName(for: $0.provider) }
        let hosting = environment.resources.first { $0.kind == .service }?.desiredProvider
            ?? needs?.first { $0.purposes.contains("hosting") }?.provider
        let cloud = hosting.map { ProviderLogo.displayName(for: $0) }
        let others = groups.keys.filter { $0 != cloud }.sorted()
        return VStack(spacing: 0) {
            Divider().padding(.bottom, 8)
            if let cloud {
                connectionRow(cloud, icon: "cloud", needs: groups[cloud] ?? [], project: project)
            }
            ForEach(others.prefix(3), id: \.self) { name in
                connectionRow(name, icon: "link", needs: groups[name] ?? [], project: project)
            }
            if others.count > 3 {
                Text("+\(others.count - 3) more integrations")
                    .font(.callout).foregroundStyle(.secondary)
            } else if cloud == nil && others.isEmpty {
                Text(needs != nil ? "No connections required" : (isRefreshing ? "Checking access…" : "Access unavailable"))
                    .foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private func connectionRow(_ name: String, icon: String, needs: [ConnectionNeed],
                               project: CompanionProject) -> some View {
        let status = ConnectionNeed.combinedStatus(needs)
        let title: String
        let color: Color
        switch status {
        case .verified: (title, color) = ("Verified", CompanionColor.success)
        case .missing: (title, color) = ("Needs access", CompanionColor.warning)
        case .unverified: (title, color) = ("Unverified", CompanionColor.warning)
        case nil: (title, color) = (isRefreshing ? "Checking…" : "Not checked", .secondary)
        }
        return Button {
            let panel = NSApplication.shared.keyWindow
            openWindow(id: "connections", value: ConnectionWindowRoute(projectID: project.id, provider: needs.first?.provider))
            panel?.orderOut(nil)
        } label: {
            HStack(spacing: 8) {
                rowLabel(name, icon: icon)
                Spacer(minLength: 0)
                Circle().fill(color).frame(width: 6, height: 6)
                Text(title).font(.callout).foregroundStyle(.secondary)
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
            }
            .frame(minHeight: 31)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .clickTargetCursor()
        .help("Manage \(name) connections for \(project.displayName)")
    }

    private var projectActions: some View {
        HStack(spacing: 10) {
            Button {
                let menuPanel = NSApplication.shared.keyWindow
                openWindow(id: "cloud-accounts", value: "local")
                menuPanel?.orderOut(nil)
            } label: {
                Label("Cloud Accounts", systemImage: "person.crop.circle")
                    .frame(maxWidth: .infinity)
            }
            .help("View local cloud sign-ins on this Mac")
            if let project = model.selectedProject {
                Button { showDetails(project) } label: {
                    Label("Project Details", systemImage: "sidebar.right")
                        .frame(maxWidth: .infinity)
                }
                .help("Open \(project.displayName) details and troubleshooting")
            }
        }
        .buttonStyle(.bordered)
        .controlSize(.regular)
        .lineLimit(1)
    }

    private var footer: some View {
        HStack(spacing: 6) {
            updateControl
                .font(.callout)
                .lineLimit(1)
            Spacer()
            SettingsLink {
                Image(systemName: "gearshape").frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Settings")
            .help("Settings")
            Divider().frame(height: 14)
            Button {
                NSApplication.shared.terminate(nil)
            } label: {
                Image(systemName: "power").frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .keyboardShortcut("q")
            .accessibilityLabel("Quit Hypervibe")
            .help("Quit Hypervibe (⌘Q)")
        }
        .buttonStyle(.borderless)
        .foregroundStyle(.secondary)
        .padding(.leading, 14)
        .padding(.trailing, 8)
        .padding(.vertical, 3)
    }

    @ViewBuilder
    private var updateControl: some View {
        switch model.companionUpdateState {
        case .available(let release):
            SettingsLink {
                Label("Update to \(release.version)…", systemImage: "arrow.down.circle")
            }
            .help("Review the update in Settings")
        case .idle, .checking:
            Text("Checking for updates…")
        case .installing:
            Text("Updating Hypervibe…")
        case .upToDate, .failed:
            Button {
                Task { await model.checkForCompanionUpdate(force: true) }
            } label: {
                if case .upToDate = model.companionUpdateState {
                    Label("Hypervibe is up to date", systemImage: "checkmark.circle")
                } else {
                    Label("Retry update check", systemImage: "arrow.clockwise")
                }
            }
            .clickTargetCursor()
            .help("Check for Hypervibe updates")
            .accessibilityHint("Checks for a newer version of Hypervibe")
        }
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

struct EnvironmentPicker: View {
    @ObservedObject var model: CompanionAppModel
    let snapshot: ProjectSnapshot

    var body: some View {
        let current = model.environment(for: snapshot.projectID)
        let title = current?.name ?? "Choose environment"
        Menu {
            ForEach(snapshot.orderedEnvironments) { environment in
                Button {
                    model.selectEnvironment(environment.releaseKey, for: snapshot.projectID)
                } label: {
                    if environment.id == current?.id {
                        Label(environment.name, systemImage: "checkmark")
                    } else {
                        Text(environment.name)
                    }
                }
            }
        } label: {
            Label(title, systemImage: "square.stack")
                .lineLimit(1).truncationMode(.middle)
        }
        .menuStyle(.button)
        .buttonStyle(.bordered)
        .accessibilityLabel("Environment: \(title)")
        .help("Switch environment (\(title))")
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
            Label(selected.displayName, systemImage: "folder").fontWeight(.semibold)
                .lineLimit(1).truncationMode(.middle)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .menuStyle(.button)
        .buttonStyle(.bordered)
        .help("Switch project or add another (\(selected.displayName))")
        .accessibilityLabel("Project: \(selected.displayName)")
        .clickTargetCursor()
    }
}
