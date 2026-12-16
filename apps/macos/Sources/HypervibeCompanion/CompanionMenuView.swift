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
        .companionBackdrop()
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

    private func fleetRow(_ project: CompanionProject) -> FleetRow {
        let status = model.status(for: project)
        var summary = status.headline
        if model.refreshErrors[project.id] == nil, let environment = model.environment(for: project.id) {
            let state = EnvironmentStatus.evaluate(environment, projectName: project.displayName)
            // The row is already about one app's default environment.
            summary = (state.issues.first?.title ?? state.label.lowercased())
                .replacingOccurrences(of: " in \(environment.name)", with: "")
        }
        return FleetRow(
            id: project.id, project: project, level: status.level, summary: summary,
            provider: model.environment(for: project.id)?.resources.first { $0.kind == .service }?.desiredProvider
        )
    }

    private var brandBar: some View {
        HStack(spacing: 8) {
            Wordmark()
            Spacer(minLength: 0)
            if !showsFleet, let project = model.selectedProject {
                if let snapshot = model.snapshot(for: project.id), snapshot.environments.count > 1 {
                    EnvironmentPicker(model: model, snapshot: snapshot)
                }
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
        // Only a known problem is worth words here.
        let status = ConnectionNeed.combinedStatus(hosting?.needs ?? [])
        let verified = status == nil || status == .verified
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
                    ProjectLogo(project: project, size: 38)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(project.displayName)
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(.white)
                            .lineLimit(1).truncationMode(.middle)
                        if let hosting, let cloud {
                            HStack(spacing: 5) {
                                ProviderLogo(provider: hosting.provider, size: 14)
                                (Text(cloud)
                                    + Text(verbatim: account.map { " · \($0)" } ?? "")
                                    + Text(verified ? "" : " · \(state.title)").foregroundStyle(state.color))
                                    .font(.terminal(11)).foregroundStyle(CompanionColor.muted)
                                    .lineLimit(1).truncationMode(.tail)
                            }
                        }
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .clickTargetCursor()
            .help(cloud.map { "Runs on \($0). Click to manage access." } ?? "Manage access")
            Spacer(minLength: 0)
        }
    }

    @ViewBuilder
    private func overview(_ project: CompanionProject) -> some View {
        let snapshot = model.snapshot(for: project.id)
        let status = model.status(for: project)
        if let error = model.refreshErrors[project.id] {
            hero(isRefreshing ? "checking…" : status.headline, color: CompanionColor.warning, symbol: "!") {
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
        _ title: String, color: Color, symbol: String = "○", value: String? = nil, @ViewBuilder detail: () -> Detail
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Status").eyebrow()
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(symbol).font(.terminal(17, weight: .bold)).foregroundStyle(color)
                Text(title)
                    .font(.terminal(17, weight: .semibold))
                    .foregroundStyle(color)
                    .lineLimit(2)
                Spacer(minLength: 0)
                if let value {
                    Text(value).font(.terminal(12)).foregroundStyle(CompanionColor.muted)
                }
            }
            detail().font(.terminal(11)).foregroundStyle(CompanionColor.muted)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .companionCardSurface(border: color.opacity(0.45))
    }

    private func health(_ project: CompanionProject, _ environment: EnvironmentSnapshot) -> some View {
        let state = EnvironmentStatus.evaluate(environment, projectName: project.displayName)
        let waiting = isRefreshing && (environment.observation?.health == .stale ||
            (environment.observation == nil && environment.publicEndpointHealth == nil))
        return hero(
            waiting ? "checking…" : state.label.lowercased(),
            color: waiting ? CompanionColor.muted : state.level.tone,
            symbol: waiting ? "○" : state.level.symbol,
            value: environment.appCheck.map { "\($0.latencyMs) ms" }
        ) {
            if !waiting, let issue = state.issues.first {
                // A failed check has nothing to add to the headline.
                if !issue.id.hasSuffix("|check-failed") {
                    Text(issue.title).font(.callout).foregroundStyle(CompanionColor.text)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let prompt = issue.chatPrompt {
                    HStack(spacing: 8) {
                        CopyPromptButton(prompt: prompt, title: "Copy fix request")
                            .buttonStyle(CompanionActionButtonStyle(tone: state.level.tone))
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
                    if let deploy { eventRow("Deploy", event: deploy) }
                    if deploy != nil, merge != nil {
                        Rectangle().fill(CompanionColor.hairline).frame(height: 1)
                    }
                    if let merge { eventRow("Merge", event: merge) }
                }
                .padding(.horizontal, 12)
                .companionCardSurface()
            }
        }
    }

    private func eventRow(_ label: String, event: ProjectActivity.Event) -> some View {
        let row = HStack(spacing: 9) {
            Text(label).eyebrow().frame(width: 50, alignment: .leading).layoutPriority(1)
            Spacer(minLength: 0)
            Group {
                if let run = event.status {
                    Text("\(run.rawValue) · \(event.date, style: .relative) ago")
                        .foregroundStyle(event.status?.color ?? CompanionColor.muted)
                } else {
                    Text(event.title.replacingOccurrences(of: " merged", with: ""))
                }
            }
            .font(.terminal(11))
            .foregroundStyle(CompanionColor.muted)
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
            .companionCardSurface()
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
                .companionCardSurface()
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
                        Text("details").font(.terminal(11, weight: .medium))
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
                    Text(release.version).font(.terminal(11, weight: .medium))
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
            Text("no projects yet").font(.terminal(15, weight: .semibold))
            Button("Add project…") { showProjectSetup() }
                .buttonStyle(CompanionActionButtonStyle())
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
                Text(title).font(.terminal(11, weight: .medium)).lineLimit(1).truncationMode(.middle)
                Image(systemName: "chevron.down").font(.system(size: 8, weight: .bold))
            }
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .foregroundStyle(current?.isProductionTarget == true ? CompanionColor.signal : CompanionColor.muted)
        .fixedSize()
        .companionChip()
        .accessibilityLabel("Environment: \(title)")
        .help("Switch environment")
        .clickTargetCursor()
    }
}

struct FleetRow: Identifiable {
    let id: UUID
    let project: CompanionProject
    var name: String { project.displayName }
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
        return ("all \(rows.count) apps live", CompanionColor.success)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 9) {
                Text((rows.map(\.level).max() ?? .unknown).symbol)
                    .font(.terminal(16, weight: .bold)).foregroundStyle(verdict.color)
                Text(verdict.text).font(.terminal(16, weight: .semibold)).foregroundStyle(verdict.color)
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
                            ProjectLogo(project: row.project, size: 30)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(row.name).fontWeight(.semibold).foregroundStyle(.white)
                                    .lineLimit(1).truncationMode(.middle)
                                HStack(alignment: .firstTextBaseline, spacing: 5) {
                                    if let provider = row.provider {
                                        ProviderLogo(provider: provider, size: 13).alignmentGuide(.firstTextBaseline) { $0[.bottom] - 2 }
                                    }
                                    Text(row.level > .unknown ? row.summary : [row.provider.map { ProviderLogo.displayName(for: $0) }, row.summary]
                                        .compactMap { $0 }.joined(separator: " · "))
                                        .font(.terminal(11))
                                        .foregroundStyle(row.level > .unknown ? row.level.color : CompanionColor.muted)
                                        .lineLimit(2)
                                        .multilineTextAlignment(.leading)
                                }
                            }
                            Spacer(minLength: 4)
                            Text(row.level.symbol).font(.terminal(13, weight: .bold)).foregroundStyle(row.level.tone)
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
            .companionCardSurface()
        }
    }
}
