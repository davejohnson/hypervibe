import AppKit
import HypervibeCompanionCore
import SwiftUI

struct CompanionMenuView: View {
    @ObservedObject var model: CompanionAppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 10) {
                header
                if let loadError = model.loadError {
                    hero(loadError, color: CompanionColor.warning) { EmptyView() }
                } else if model.projects.isEmpty {
                    emptyState
                    macAccounts
                } else if let project = model.selectedProject {
                    overview(project)
                }
            }
            .padding(12)
            Rectangle().fill(CompanionColor.hairline).frame(height: 1)
            footer
        }
        .frame(width: 340)
        .fixedSize(horizontal: false, vertical: true)
        .companionBackdrop(glow: glow)
        .task {
            await model.loadIfNeeded()
            await model.refreshCloudAccounts()
            await model.checkForCompanionUpdate()
        }
        .onChange(of: model.selectedProjectID, initial: true) {
            Task { await model.refreshSelectedProjectIfStale() }
        }
    }

    private var isRefreshing: Bool {
        model.selectedProject.map { model.refreshingProjectIDs.contains($0.id) } == true
    }

    /// The whole panel takes on the colour of the project's state.
    private var glow: Color {
        guard let project = model.selectedProject else { return CompanionColor.accent }
        let level = model.status(for: project).level
        return level == .unknown ? CompanionColor.accent : level.color
    }

    private var header: some View {
        HStack(spacing: 6) {
            if let project = model.selectedProject {
                ProjectMenu(
                    projects: model.projects.map { ($0, model.status(for: $0).level) },
                    selected: project, level: model.status(for: project).level,
                    selection: $model.selectedProjectID, addProject: showProjectSetup
                )
                if let snapshot = model.snapshot(for: project.id), !snapshot.environments.isEmpty {
                    EnvironmentPicker(model: model, snapshot: snapshot)
                }
                Spacer(minLength: 0)
                Button {
                    Task {
                        await model.refreshSelectedProject()
                        await model.refreshCloudAccounts(force: true)
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .rotationEffect(.degrees(isRefreshing ? 360 : 0))
                        .animation(
                            isRefreshing ? .linear(duration: 0.9).repeatForever(autoreverses: false) : .default,
                            value: isRefreshing
                        )
                }
                .buttonStyle(CompanionIconButtonStyle())
                .accessibilityLabel("Refresh")
                .help("Refresh")
                .disabled(isRefreshing)
            } else {
                Text("Hypervibe").font(.system(size: 14, weight: .bold, design: .rounded))
                Spacer()
            }
        }
    }

    @ViewBuilder
    private func overview(_ project: CompanionProject) -> some View {
        let snapshot = model.snapshot(for: project.id)
        let status = model.status(for: project)
        if let error = model.refreshErrors[project.id] {
            hero(isRefreshing ? "Checking…" : status.headline, color: CompanionColor.warning) {
                if let previous = model.snapshots[project.id] {
                    Text("Last good check \(previous.generatedAt, style: .relative) ago")
                }
            }
            .help(error)
        } else if let environment = model.environment(for: project.id) {
            health(project, environment)
            activity(project, hasGitHub: snapshot?.github != nil)
            access(environment, project: project)
        } else if project.readiness == .uninitialized {
            hero(status.headline, color: CompanionColor.accent) {
                if let detail = status.detail { Text(detail).fixedSize(horizontal: false, vertical: true) }
                CopyPromptButton(prompt: ChatPrompts.starter, title: "Copy starter prompt").id(project.id)
            }
        } else if let snapshot {
            hero(snapshot.environments.isEmpty ? "No environments yet" : "Pick an environment",
                 color: CompanionColor.idle) { EmptyView() }
        } else {
            hero(isRefreshing ? "Reading project…" : status.headline, color: CompanionColor.idle) { EmptyView() }
        }
    }

    private func hero<Detail: View>(
        _ title: String, color: Color, value: String? = nil, @ViewBuilder detail: () -> Detail
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 9) {
                StatusLight(color: color, size: 10)
                Text(title)
                    .font(.system(size: 19, weight: .bold, design: .rounded))
                    .lineLimit(2)
                Spacer(minLength: 0)
                if let value {
                    Text(value)
                        .font(.system(size: 13, weight: .medium, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
            }
            detail().font(.callout).foregroundStyle(.secondary)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            LinearGradient(colors: [color.opacity(0.18), color.opacity(0.04)],
                           startPoint: .topLeading, endPoint: .bottomTrailing),
            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
        )
        .overlay {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(color.opacity(0.30), lineWidth: 1)
        }
    }

    private func health(_ project: CompanionProject, _ environment: EnvironmentSnapshot) -> some View {
        let state = EnvironmentStatus.evaluate(environment, projectName: project.displayName)
        let waiting = isRefreshing && (environment.observation?.health == .stale ||
            (environment.observation == nil && environment.publicEndpointHealth == nil))
        return hero(
            waiting ? "Checking…" : state.label,
            color: waiting || state.level == .unknown ? CompanionColor.idle : state.level.color,
            value: environment.appCheck.map { "\($0.latencyMs) ms" }
        ) {
            HStack(spacing: 6) {
                if let url = environment.appURL, let host = url.host() {
                    Link(destination: url) {
                        HStack(spacing: 4) {
                            Text(host).truncationMode(.middle).lineLimit(1)
                            Image(systemName: "arrow.up.right").font(.caption)
                        }
                    }
                    .help(url.absoluteString)
                    .clickTargetCursor()
                }
                Spacer(minLength: 0)
                if !isRefreshing, environment.observation != nil, let snapshot = model.snapshots[project.id] {
                    Text("\(snapshot.generatedAt, style: .relative) ago").monospacedDigit()
                }
            }
        }
    }

    private func activity(_ project: CompanionProject, hasGitHub: Bool) -> some View {
        let activity = model.activity[project.id]
        let deploy = activity?.events.first { $0.status != nil }
        let merge = activity?.events.first { $0.status == nil }
        return VStack(spacing: 0) {
            eventRow("Deploy", icon: "shippingbox.fill", event: deploy,
                     unavailable: activity?.unavailable.contains { $0 != "Pull requests" } == true)
            if hasGitHub || merge != nil || activity?.unavailable.contains("GitHub activity") == true {
                Rectangle().fill(CompanionColor.hairline).frame(height: 1)
                eventRow("Merge", icon: "arrow.triangle.merge", event: merge,
                         unavailable: activity?.unavailable.contains { $0 == "GitHub activity" || $0 == "Pull requests" } == true)
            }
        }
        .padding(.horizontal, 12)
        .companionCardSurface(cornerRadius: 12)
    }

    private func eventRow(_ label: String, icon: String, event: ProjectActivity.Event?,
                          unavailable: Bool) -> some View {
        let row = HStack(spacing: 9) {
            Image(systemName: icon)
                .font(.system(size: 12))
                .foregroundStyle(event?.status?.color ?? Color.secondary)
                .frame(width: 16)
            Text(label).fontWeight(.medium).layoutPriority(1)
            Spacer(minLength: 0)
            Group {
                if let event, let run = event.status {
                    Text("\(run.rawValue.capitalized) · \(event.date, style: .relative) ago")
                } else if let event {
                    Text(event.title.replacingOccurrences(of: " merged", with: ""))
                } else {
                    Text(isRefreshing ? "…" : (unavailable ? "Unavailable" : "None yet"))
                }
            }
            .font(.callout)
            .foregroundStyle(.secondary)
            if event?.url != nil {
                Image(systemName: "arrow.up.right").font(.caption).foregroundStyle(.tertiary)
            }
        }
        .lineLimit(1)
        .frame(height: 34)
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

    @ViewBuilder
    private func access(_ environment: EnvironmentSnapshot, project: CompanionProject) -> some View {
        let needs = model.connections[project.id]?.filter { $0.applies(to: environment) }
        let groups = Dictionary(grouping: needs ?? []) { ProviderLogo.displayName(for: $0.provider) }
        let hosting = environment.resources.first { $0.kind == .service }?.desiredProvider
            ?? needs?.first { $0.purposes.contains("hosting") }?.provider
        let cloud = hosting.map { ProviderLogo.displayName(for: $0) }
        let others = groups.keys.filter { $0 != cloud }.sorted()
        if hosting == nil && others.isEmpty {
            macAccounts
        } else {
            VStack(alignment: .leading, spacing: 0) {
                if let hosting, let cloud {
                    cloudRow(hosting, name: cloud, needs: groups[cloud] ?? [], project: project)
                }
                if hosting != nil && !others.isEmpty {
                    Rectangle().fill(CompanionColor.hairline).frame(height: 1)
                }
                if !others.isEmpty {
                    HStack(spacing: 8) {
                        ForEach(others, id: \.self) { name in
                            integrationChip(name, needs: groups[name] ?? [], project: project)
                        }
                    }
                    .padding(.vertical, 9)
                }
            }
            .padding(.horizontal, 12)
            .companionCardSurface(cornerRadius: 12)
        }
    }

    private func accessState(_ needs: [ConnectionNeed]) -> (title: String, color: Color) {
        switch ConnectionNeed.combinedStatus(needs) {
        case .verified: ("Connected", CompanionColor.success)
        case .missing: ("Needs access", CompanionColor.warning)
        case .unverified: ("Unverified", CompanionColor.warning)
        case nil: (isRefreshing ? "Checking…" : "Not checked", CompanionColor.idle)
        }
    }

    /// The hosting cloud with the account this Mac is signed in to. The light
    /// reports the project's own access, which can use a different account.
    private func cloudRow(_ provider: String, name: String, needs: [ConnectionNeed],
                          project: CompanionProject) -> some View {
        let state = accessState(needs)
        let account = model.cloudAccounts?.account(for: name)
        let identity = account.map(Self.identity) ?? state.title
        return Button {
            showConnections(project, provider: needs.first?.provider ?? provider)
        } label: {
            HStack(spacing: 10) {
                ProviderLogo(provider: provider, size: 30)
                VStack(alignment: .leading, spacing: 1) {
                    Text(name).fontWeight(.semibold)
                    Text(verbatim: identity)
                        .font(.callout).foregroundStyle(.secondary)
                        .lineLimit(1).truncationMode(.middle)
                }
                Spacer(minLength: 4)
                // The account line already says who; spell out only a problem.
                if account != nil, ConnectionNeed.combinedStatus(needs) != .verified {
                    Text(state.title).font(.callout).foregroundStyle(state.color)
                }
                StatusLight(color: state.color, size: 7)
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
            }
            .frame(height: 50)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .clickTargetCursor()
        .accessibilityLabel("\(name), \(identity). Project access: \(state.title)")
        .help("This Mac: \(identity)\n\(project.displayName) access: \(state.title)")
    }

    private func integrationChip(_ name: String, needs: [ConnectionNeed],
                                 project: CompanionProject) -> some View {
        let state = accessState(needs)
        let verified = ConnectionNeed.combinedStatus(needs) == .verified
        return Button {
            showConnections(project, provider: needs.first?.provider)
        } label: {
            ProviderLogo(provider: needs.first?.provider ?? name, size: 24)
                .overlay(alignment: .bottomTrailing) {
                    // Shape changes with state so colour is never the only signal.
                    Image(systemName: verified ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(state.color)
                        .background(Circle().fill(CompanionColor.canvas).padding(1))
                        .offset(x: 4, y: 4)
                }
        }
        .buttonStyle(.plain)
        .clickTargetCursor()
        .accessibilityLabel("\(name): \(state.title)")
        .help("\(name): \(state.title)")
    }

    /// Without a project cloud to show, list the clouds this Mac is signed in to.
    @ViewBuilder
    private var macAccounts: some View {
        if let accounts = model.cloudAccounts {
            let rows = [("gcp", accounts.gcp), ("aws", accounts.aws), ("azure", accounts.azure)].filter {
                if case .signedIn = $0.1 { true } else { false }
            }
            if !rows.isEmpty {
                VStack(spacing: 0) {
                    ForEach(rows, id: \.0) { provider, account in
                        HStack(spacing: 10) {
                            ProviderLogo(provider: provider, size: 24)
                            Text(verbatim: Self.identity(account))
                                .font(.callout).lineLimit(1).truncationMode(.middle)
                            Spacer(minLength: 0)
                        }
                        .frame(height: 38)
                    }
                }
                .padding(.horizontal, 12)
                .companionCardSurface(cornerRadius: 12)
            }
        }
    }

    private static func identity(_ account: CloudAccounts.Account) -> String {
        switch account {
        case .signedIn(let user, _): user
        case .notSignedIn: "Not signed in on this Mac"
        case .unknown: "Sign-in unknown"
        }
    }

    private var footer: some View {
        HStack(spacing: 6) {
            if let project = model.selectedProject {
                Button { showDetails(project) } label: {
                    HStack(spacing: 4) {
                        Text("Details").fontWeight(.medium)
                        Image(systemName: "chevron.right").font(.caption2.weight(.bold))
                    }
                    .companionChip()
                }
                .buttonStyle(.plain)
                .clickTargetCursor()
                .help("Open \(project.displayName) details")
            }
            updateControl
            Spacer()
            SettingsLink { Image(systemName: "gearshape") }
                .buttonStyle(CompanionIconButtonStyle())
                .accessibilityLabel("Settings")
                .help("Settings")
            Button {
                NSApplication.shared.terminate(nil)
            } label: {
                Image(systemName: "power")
            }
            .buttonStyle(CompanionIconButtonStyle())
            .keyboardShortcut("q")
            .accessibilityLabel("Quit Hypervibe")
            .help("Quit Hypervibe (⌘Q)")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }

    /// Silent unless there is something to do about it.
    @ViewBuilder
    private var updateControl: some View {
        switch model.companionUpdateState {
        case .available(let release):
            SettingsLink {
                HStack(spacing: 4) {
                    Image(systemName: "arrow.down").font(.caption2.weight(.bold))
                    Text(release.version).fontWeight(.medium)
                }
                .foregroundStyle(CompanionColor.accent)
                .companionChip()
            }
            .buttonStyle(.plain)
            .clickTargetCursor()
            .accessibilityLabel("Update to \(release.version)")
            .help("Update to \(release.version)")
        case .installing:
            ProgressView().controlSize(.small).help("Updating Hypervibe…")
        case .failed:
            Button {
                Task { await model.checkForCompanionUpdate(force: true) }
            } label: {
                Image(systemName: "arrow.down.circle.dotted").foregroundStyle(CompanionColor.warning)
            }
            .buttonStyle(CompanionIconButtonStyle())
            .accessibilityLabel("Retry update check")
            .help("Update check failed. Click to retry.")
        case .idle, .checking, .upToDate:
            EmptyView()
        }
    }

    private func showConnections(_ project: CompanionProject, provider: String?) {
        let panel = NSApplication.shared.keyWindow
        openWindow(id: "connections", value: ConnectionWindowRoute(projectID: project.id, provider: provider))
        panel?.orderOut(nil)
    }

    private func showDetails(_ project: CompanionProject) {
        let menuPanel = NSApplication.shared.keyWindow
        openWindow(id: "project-details", value: project.id)
        menuPanel?.orderOut(nil)
    }

    private var emptyState: some View {
        VStack(spacing: 10) {
            RocketIcon(alert: false).frame(width: 34, height: 34).foregroundStyle(CompanionColor.accent)
            Text("No projects yet").font(.system(size: 17, weight: .bold, design: .rounded))
            Button("Add Project…") { showProjectSetup() }
                .buttonStyle(.borderedProminent)
                .clickTargetCursor()
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 18)
    }

    private func showProjectSetup() {
        let menuPanel = NSApplication.shared.keyWindow
        openWindow(id: "project-setup", value: "add-project")
        menuPanel?.orderOut(nil)
    }
}

private extension CloudAccounts {
    func account(for cloud: String) -> Account? {
        switch cloud {
        case "Google Cloud": gcp
        case "AWS": aws
        case "Azure": azure
        default: nil
        }
    }
}

struct EnvironmentPicker: View {
    @ObservedObject var model: CompanionAppModel
    let snapshot: ProjectSnapshot

    var body: some View {
        let current = model.environment(for: snapshot.projectID)
        let title = current?.name ?? "Pick…"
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
            Text(title).lineLimit(1).truncationMode(.middle)
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .foregroundStyle(current?.isProductionTarget == true ? CompanionColor.accent : Color.secondary)
        .fixedSize()
        .companionChip()
        .accessibilityLabel("Environment: \(title)")
        .help("Switch environment")
        .clickTargetCursor()
    }
}

/// The project's name is the control: click it to switch project or add one.
struct ProjectMenu: View {
    let projects: [(project: CompanionProject, level: StatusLevel)]
    let selected: CompanionProject
    let level: StatusLevel
    @Binding var selection: UUID?
    let addProject: () -> Void

    var body: some View {
        HStack(spacing: 7) {
            StatusLight(color: level == .unknown ? CompanionColor.idle : level.color, size: 7)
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
                    .font(.system(size: 14, weight: .bold, design: .rounded))
                    .lineLimit(1).truncationMode(.middle)
            }
            .menuStyle(.button)
            .buttonStyle(.plain)
        }
        .companionChip()
        .help("Switch project or add another")
        .accessibilityLabel("Project: \(selected.displayName)")
        .clickTargetCursor()
    }
}
