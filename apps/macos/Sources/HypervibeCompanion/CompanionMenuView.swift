import AppKit
import HypervibeCompanionCore
import SwiftUI

struct CompanionMenuView: View {
    @ObservedObject var model: CompanionAppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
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
        .buttonStyle(.plain)
        .padding(17)
        .frame(width: 352)
        .fixedSize(horizontal: false, vertical: true)
        .background {
            RadialGradient(colors: [CompanionColor.accent.opacity(0.09), .clear],
                           center: .topLeading, startRadius: 0, endRadius: 190)
                .background(CompanionColor.menu)
        }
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
        HStack(spacing: 10) {
            RocketIcon()
                .frame(width: 22, height: 22)
                .foregroundStyle(CompanionColor.accent)
                .frame(width: 40, height: 40)
                .background(CompanionColor.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
            if let project = model.selectedProject {
                VStack(alignment: .leading, spacing: 3) {
                    ProjectMenu(
                        projects: model.projects.map { ($0, model.status(for: $0).level) },
                        selected: project, selection: $model.selectedProjectID, addProject: showProjectSetup
                    )
                    if let snapshot = model.snapshot(for: project.id), !snapshot.environments.isEmpty {
                        EnvironmentPicker(model: model, snapshot: snapshot)
                    }
                }
            } else {
                Text("Hypervibe").font(.title3.weight(.semibold))
                Spacer()
            }
            Button {
                Task { await model.refreshSelectedProject() }
            } label: {
                Image(systemName: "arrow.clockwise").frame(width: 22, height: 26)
            }
            .help("Refresh project")
            .accessibilityLabel("Refresh project")
            .disabled(model.selectedProject == nil || isRefreshing)
            .foregroundStyle(.secondary)

            Menu {
                SettingsLink { Text("Settings…") }
                if case .available(let release) = model.companionUpdateState {
                    SettingsLink { Text("Update to \(release.version)…") }
                }
                Divider()
                Button("Quit Hypervibe") { NSApplication.shared.terminate(nil) }
                    .keyboardShortcut("q")
            } label: {
                Image(systemName: "ellipsis").frame(width: 22, height: 26)
                    .foregroundStyle(.secondary)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .accessibilityLabel("Settings, updates and quit")
        }
    }

    @ViewBuilder
    private func overview(_ project: CompanionProject) -> some View {
        let snapshot = model.snapshot(for: project.id)
        let status = model.status(for: project)
        if model.refreshErrors[project.id] != nil {
            Button { showDetails(project) } label: {
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(status.headline).font(.headline)
                        if let previous = model.snapshots[project.id] {
                            Text("Last refresh \(previous.generatedAt, style: .relative) ago")
                                .font(.callout).foregroundStyle(.secondary)
                        }
                    }
                    Spacer()
                    Text("Show details").foregroundStyle(.secondary)
                }
                .contentShape(Rectangle())
            }
        } else if let environment = model.environment(for: project.id) {
            health(project, environment)
            let activity = model.activity[project.id]
            let deploy = activity?.events.first { $0.status != nil }
            let merge = activity?.events.first { $0.status == nil }
            VStack(spacing: 0) {
                eventRow("Latest deploy", icon: "shippingbox", event: deploy, project: project,
                         unavailable: activity?.unavailable.contains { $0 != "Pull requests" } == true)
                if snapshot?.github != nil || merge != nil || activity?.unavailable.contains("GitHub activity") == true {
                    eventRow("Latest merge", icon: "arrow.triangle.branch", event: merge, project: project,
                             unavailable: activity?.unavailable.contains { $0 == "GitHub activity" || $0 == "Pull requests" } == true)
                }
            }
            Divider()
            integrations(environment, project: project)
        } else if project.readiness == .uninitialized {
            VStack(alignment: .leading, spacing: 6) {
                Text(status.headline).font(.headline)
                if let detail = status.detail { Text(detail).foregroundStyle(.secondary) }
                CopyPromptButton(prompt: ChatPrompts.starter, title: "Copy starter prompt").id(project.id)
            }
        } else if let snapshot {
            Text(snapshot.environments.isEmpty ? "No environments enabled" : "Choose an environment above to check it.")
                .foregroundStyle(.secondary)
        } else {
            Text(isRefreshing ? "Reading project…" : status.headline).foregroundStyle(.secondary)
        }
    }

    private func health(_ project: CompanionProject, _ environment: EnvironmentSnapshot) -> some View {
        let state = EnvironmentStatus.evaluate(environment, projectName: project.displayName)
        let waiting = isRefreshing && (environment.observation?.health == .stale ||
            (environment.observation == nil && environment.publicEndpointHealth == nil))
        let title = waiting ? "Checking…" : (state.label == "Live" ? "Web responding" : state.label)
        return HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 7) {
                    Circle().fill(state.level.color).frame(width: 7, height: 7)
                    Text(title).font(.system(size: 16, weight: .semibold, design: .rounded))
                        .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                }
                if state.level >= .attention {
                    Button("View issue ›") { showDetails(project) }
                        .foregroundStyle(.secondary)
                } else if let url = environment.appURL, let host = url.host() {
                    Link(destination: url) {
                        HStack(spacing: 5) {
                            Text(host).truncationMode(.middle).lineLimit(1)
                            Image(systemName: "arrow.up.right").font(.caption)
                        }
                    }
                    .foregroundStyle(.secondary)
                    .help(url.absoluteString)
                }
            }
            Spacer(minLength: 0)
            if let check = environment.appCheck {
                VStack(alignment: .trailing, spacing: 6) {
                    Text("\(check.latencyMs) ms")
                        .font(.system(size: 17, weight: .semibold, design: .rounded)).monospacedDigit()
                    Text("Web response").foregroundStyle(.secondary)
                }
                .fixedSize()
                .help("Last response from \(check.service)")
            }
        }
        .font(.callout)
        .padding(13)
        .frame(minHeight: 70)
        .background(Color.primary.opacity(0.032), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.primary.opacity(0.1), lineWidth: 0.7))
    }

    private func eventRow(_ label: String, icon: String, event: ProjectActivity.Event?,
                          project: CompanionProject, unavailable: Bool) -> some View {
        Button {
            if let url = event?.url {
                NSWorkspace.shared.open(url)
            } else {
                showDetails(project)
            }
        } label: {
            HStack(spacing: 9) {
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
                Image(systemName: event?.url == nil ? "chevron.right" : "arrow.up.right")
                    .font(.caption).foregroundStyle(.secondary)
            }
            .lineLimit(1)
            .frame(minHeight: 31)
            .contentShape(Rectangle())
        }
        .help(event?.title ?? "Show activity in Project Details")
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
            HStack {
                Text("CLOUD & INTEGRATIONS")
                    .font(.system(size: 10, weight: .semibold)).tracking(1).foregroundStyle(.secondary)
                Spacer()
                accountsButton
            }
            .padding(.bottom, 5)
            if let cloud {
                connectionRow(cloud, icon: "cloud", needs: groups[cloud] ?? [], project: project)
            }
            ForEach(others.prefix(3), id: \.self) { name in
                connectionRow(name, icon: "link", needs: groups[name] ?? [], project: project)
            }
            if others.count > 3 {
                Button("Show all in Project details") { showDetails(project) }
                    .font(.callout).frame(maxWidth: .infinity, alignment: .leading)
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
        .help("Manage \(name) connections for \(project.displayName)")
    }

    private var accountsButton: some View {
        Group {
            Button("Cloud Accounts…") {
                let menuPanel = NSApplication.shared.keyWindow
                openWindow(id: "cloud-accounts", value: "local")
                menuPanel?.orderOut(nil)
            }
        }
        .font(.callout)
        .foregroundStyle(.secondary)
    }

    private var footer: some View {
        HStack {
            if let project = model.selectedProject {
                if model.environment(for: project.id) == nil || model.refreshErrors[project.id] != nil {
                    accountsButton
                } else if let snapshot = model.snapshot(for: project.id) {
                    if model.environment(for: project.id)?.observation == nil {
                        Text(isRefreshing ? "Checking…" : "Not checked yet")
                    } else if model.environment(for: project.id)?.observation?.health == .stale {
                        Text("Last check \(snapshot.generatedAt, style: .relative) ago")
                    } else {
                        Text("Checked \(snapshot.generatedAt, style: .relative) ago")
                    }
                }
                Spacer(minLength: 4)
                Button { showDetails(project) } label: {
                    HStack(spacing: 7) {
                        Text("Project details").font(.body.weight(.semibold)).foregroundStyle(.primary)
                        Image(systemName: "chevron.right").font(.caption)
                    }
                }
                .fixedSize()
            } else {
                accountsButton
            }
        }
        .font(.callout)
        .foregroundStyle(.secondary)
        .lineLimit(1)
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
            HStack(spacing: 6) {
                Text(title).lineLimit(1).truncationMode(.middle)
                Image(systemName: "chevron.down").font(.caption)
            }
            .foregroundStyle(.secondary)
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .accessibilityLabel("Environment: \(title)")
        .help("Switch environment")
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
                    .font(.system(size: 17, weight: .semibold, design: .rounded))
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
