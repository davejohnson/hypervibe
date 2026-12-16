import AppKit
import HypervibeCompanionCore
import SwiftUI

struct CompanionMenuView: View {
    @ObservedObject var model: CompanionAppModel
    @Environment(\.openWindow) private var openWindow
    /// With several apps the panel opens on all of them; one click focuses an app.
    @State private var focused = false

    private var showsFleet: Bool { model.projects.count > 1 && !focused }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 10) {
                brandBar
                if let loadError = model.loadError {
                    hero(loadError, color: CompanionColor.warning) { EmptyView() }
                } else if model.projects.isEmpty {
                    emptyState
                    macAccounts
                } else if showsFleet {
                    FleetView(rows: model.projects.map(fleetRow), addProject: showProjectSetup) { id in
                        model.selectedProjectID = id
                        focused = true
                        Task { await model.refreshSelectedProjectIfStale() }
                    }
                } else if let project = model.selectedProject {
                    identity(project)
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
        let level = showsFleet
            ? model.projects.map { model.status(for: $0).level }.max()
            : model.selectedProject.map { model.status(for: $0).level }
        guard let level, level != .unknown else { return CompanionColor.accent }
        return level.color
    }

    private func fleetRow(_ project: CompanionProject) -> FleetRow {
        let status = model.status(for: project)
        var summary = status.headline
        if model.refreshErrors[project.id] == nil, let environment = model.environment(for: project.id) {
            let state = EnvironmentStatus.evaluate(environment, projectName: project.displayName)
            // The row is already about one app's default environment.
            summary = (state.issues.first?.title ?? state.label)
                .replacingOccurrences(of: " in \(environment.name)", with: "")
            if state.level == .good, let check = environment.appCheck { summary += " · \(check.latencyMs) ms" }
        }
        return FleetRow(
            id: project.id, name: project.displayName, level: status.level, summary: summary,
            provider: model.environment(for: project.id)?.resources.first { $0.kind == .service }?.desiredProvider
        )
    }

    private var brandBar: some View {
        HStack(spacing: 8) {
            RocketIcon(alert: false)
                .foregroundStyle(.white)
                .padding(5)
                .frame(width: 24, height: 24)
                .background(CompanionColor.brand, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .accessibilityHidden(true)
            Text("hypervibe")
                .font(.system(size: 16, weight: .heavy, design: .rounded))
                .foregroundStyle(CompanionColor.brand)
            Spacer(minLength: 0)
            if !showsFleet, model.selectedProject != nil {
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
            }
        }
    }

    private func hosting(_ project: CompanionProject) -> (provider: String, needs: [ConnectionNeed])? {
        guard let environment = model.environment(for: project.id) else { return nil }
        let needs = model.connections[project.id]?.filter { $0.applies(to: environment) } ?? []
        guard let provider = environment.resources.first(where: { $0.kind == .service })?.desiredProvider
            ?? needs.first(where: { $0.purposes.contains("hosting") })?.provider else { return nil }
        let cloud = ProviderLogo.displayName(for: provider)
        return (provider, needs.filter { ProviderLogo.displayName(for: $0.provider) == cloud })
    }

    /// What this is, where it runs and as whom, before any status. The account
    /// is this Mac's sign-in; a project access problem is spelled out beside it.
    private func identity(_ project: CompanionProject) -> some View {
        let hosting = hosting(project)
        let cloud = hosting.map { ProviderLogo.displayName(for: $0.provider) }
        let state = accessState(hosting?.needs ?? [])
        let account: String? = cloud.flatMap { model.cloudAccounts?.account(for: $0) }.flatMap {
            if case .signedIn(let user, _) = $0 { user } else { nil }
        }
        let verified = ConnectionNeed.combinedStatus(hosting?.needs ?? []) == .verified
        return HStack(spacing: 8) {
            if model.projects.count > 1 {
                Button { focused = false } label: { Image(systemName: "chevron.left") }
                    .buttonStyle(CompanionIconButtonStyle())
                    .accessibilityLabel("All apps")
                    .help("All apps")
            }
            Button {
                showConnections(project, provider: hosting?.needs.first?.provider ?? hosting?.provider)
            } label: {
                HStack(spacing: 10) {
                    if let hosting { ProviderLogo(provider: hosting.provider, size: 36) }
                    VStack(alignment: .leading, spacing: 1) {
                        Text(project.displayName)
                            .font(.system(size: 15, weight: .bold, design: .rounded))
                            .lineLimit(1).truncationMode(.middle)
                        if let cloud {
                            (Text(cloud).foregroundStyle(.primary)
                                + Text(verbatim: account.map { " · \($0)" } ?? "")
                                + Text(verified ? "" : " · \(state.title)").foregroundStyle(state.color))
                                .font(.callout).foregroundStyle(.secondary)
                                .lineLimit(1).truncationMode(.middle)
                        }
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .clickTargetCursor()
            .help(cloud.map { "Runs on \($0). Click to manage access." } ?? "Manage access")
            Spacer(minLength: 0)
            if let snapshot = model.snapshot(for: project.id), snapshot.environments.count > 1 {
                EnvironmentPicker(model: model, snapshot: snapshot)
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
            activity(project)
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
            if !waiting, let issue = state.issues.first {
                // A failed check has nothing to add to the headline.
                if !issue.id.hasSuffix("|check-failed") {
                    Text(issue.title).foregroundStyle(.primary).fixedSize(horizontal: false, vertical: true)
                }
                if let prompt = issue.chatPrompt {
                    HStack(spacing: 8) {
                        CopyPromptButton(prompt: prompt, title: "Copy fix request")
                            .buttonStyle(.borderedProminent)
                            .tint(state.level.color.opacity(0.85))
                        if state.issues.count > 1 {
                            Text("+\(state.issues.count - 1) more in Details")
                        }
                    }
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
                    .clickTargetCursor()
                }
                Spacer(minLength: 0)
                if !isRefreshing, environment.observation != nil, let snapshot = model.snapshots[project.id] {
                    Text("\(snapshot.generatedAt, style: .relative) ago").monospacedDigit()
                }
            }
        }
    }

    private func activity(_ project: CompanionProject) -> some View {
        let activity = model.activity[project.id]
        let deploy = activity?.events.first { $0.status != nil }
        let merge = activity?.events.first { $0.status == nil }
        return Group {
            if deploy != nil || merge != nil {
                VStack(spacing: 0) {
                    if let deploy { eventRow("Deploy", icon: "shippingbox.fill", event: deploy) }
                    if deploy != nil, merge != nil {
                        Rectangle().fill(CompanionColor.hairline).frame(height: 1)
                    }
                    if let merge { eventRow("Merge", icon: "arrow.triangle.merge", event: merge) }
                }
                .padding(.horizontal, 12)
                .companionCardSurface(cornerRadius: 12)
            }
        }
    }

    private func eventRow(_ label: String, icon: String, event: ProjectActivity.Event) -> some View {
        let row = HStack(spacing: 9) {
            Image(systemName: icon)
                .font(.system(size: 12))
                .foregroundStyle(event.status?.color ?? Color.secondary)
                .frame(width: 16)
            Text(label).fontWeight(.medium).layoutPriority(1)
            Spacer(minLength: 0)
            Group {
                if let run = event.status {
                    Text("\(run.rawValue.capitalized) · \(event.date, style: .relative) ago")
                } else {
                    Text(event.title.replacingOccurrences(of: " merged", with: ""))
                }
            }
            .font(.callout)
            .foregroundStyle(.secondary)
            if event.url != nil {
                Image(systemName: "arrow.up.right").font(.caption).foregroundStyle(.tertiary)
            }
        }
        .lineLimit(1)
        .frame(height: 34)
        .contentShape(Rectangle())
        return Group {
            if let url = event.url {
                Link(destination: url) { row }.buttonStyle(.plain).clickTargetCursor()
            } else {
                row
            }
        }
        .help(event.title)
    }

    /// Other services appear only when one needs the user, named in words.
    @ViewBuilder
    private func access(_ environment: EnvironmentSnapshot, project: CompanionProject) -> some View {
        let needs = model.connections[project.id]?.filter { $0.applies(to: environment) } ?? []
        let cloud = hosting(project).map { ProviderLogo.displayName(for: $0.provider) }
        let groups = Dictionary(grouping: needs) { ProviderLogo.displayName(for: $0.provider) }
        let waiting = groups.keys.filter { $0 != cloud && ConnectionNeed.combinedStatus(groups[$0] ?? []) != .verified }.sorted()
        if !waiting.isEmpty {
            VStack(spacing: 0) {
                ForEach(waiting, id: \.self) { name in
                    Button {
                        showConnections(project, provider: groups[name]?.first?.provider)
                    } label: {
                        HStack(spacing: 9) {
                            ProviderLogo(provider: groups[name]?.first?.provider ?? name, size: 22)
                            Text(name).fontWeight(.medium)
                            Spacer(minLength: 0)
                            Text(accessState(groups[name] ?? []).title)
                                .font(.callout).foregroundStyle(CompanionColor.warning)
                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                        }
                        .frame(height: 36)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .clickTargetCursor()
                }
            }
            .padding(.horizontal, 12)
            .companionCardSurface(cornerRadius: 12)
        } else if cloud == nil {
            macAccounts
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
            if !showsFleet, let project = model.selectedProject {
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
            HStack(spacing: 4) {
                Text(title).lineLimit(1).truncationMode(.middle)
                Image(systemName: "chevron.down").font(.system(size: 8, weight: .bold))
            }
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

struct FleetRow: Identifiable {
    let id: UUID
    let name: String
    let level: StatusLevel
    let summary: String
    let provider: String?
}

/// Every app at once, worst first, under one verdict.
struct FleetView: View {
    let rows: [FleetRow]
    let addProject: () -> Void
    let open: (UUID) -> Void

    private var verdict: (text: String, color: Color) {
        let needy = rows.filter { $0.level > .unknown }.count
        let unchecked = rows.filter { $0.level == .unknown }.count
        if needy > 0 {
            let worst = rows.map(\.level).max() ?? .attention
            return (needy == 1 ? "1 app needs you" : "\(needy) apps need you", worst.color)
        }
        if unchecked > 0 {
            return ("\(rows.count - unchecked) live · \(unchecked) not checked", CompanionColor.idle)
        }
        return ("All \(rows.count) apps live", CompanionColor.success)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 9) {
                StatusLight(color: verdict.color, size: 10)
                Text(verdict.text).font(.system(size: 19, weight: .bold, design: .rounded))
                Spacer(minLength: 0)
                Button(action: addProject) { Image(systemName: "plus") }
                    .buttonStyle(CompanionIconButtonStyle())
                    .accessibilityLabel("Add project")
                    .help("Add project")
            }
            .padding(.leading, 2)
            let sorted = rows.sorted { ($0.level, $1.name) > ($1.level, $0.name) }
            VStack(spacing: 0) {
                ForEach(sorted) { row in
                    if row.id != sorted.first?.id {
                        Rectangle().fill(CompanionColor.hairline).frame(height: 1)
                    }
                    Button { open(row.id) } label: {
                        HStack(spacing: 9) {
                            if let provider = row.provider { ProviderLogo(provider: provider, size: 28) }
                            VStack(alignment: .leading, spacing: 1) {
                                Text(row.name).fontWeight(.semibold).lineLimit(1).truncationMode(.middle)
                                Text(row.level > .unknown ? row.summary : [row.provider.map { ProviderLogo.displayName(for: $0) }, row.summary]
                                    .compactMap { $0 }.joined(separator: " · "))
                                    .font(.callout)
                                    .foregroundStyle(row.level > .unknown ? row.level.color : Color.secondary)
                                    .lineLimit(2)
                                    .multilineTextAlignment(.leading)
                            }
                            Spacer(minLength: 4)
                            StatusLight(color: row.level == .unknown ? CompanionColor.idle : row.level.color, size: 8)
                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                        }
                        .padding(.vertical, 7)
                        .frame(minHeight: 52)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .clickTargetCursor()
                    .accessibilityLabel("\(row.name): \(row.summary)")
                }
            }
            .padding(.horizontal, 12)
            .companionCardSurface(cornerRadius: 12)
        }
    }
}
