import AppKit
import HypervibeCompanionCore
import SwiftUI

struct CompanionMenuView: View {
    @ObservedObject var model: CompanionAppModel
    @Environment(\.openWindow) private var openWindow
    /// Every app is a bar; the selected one stays open unless folded by hand.
    @State private var folded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let loadError = model.loadError {
                hero(loadError, color: CompanionColor.warning) { EmptyView() }.padding(12)
            } else if model.projects.isEmpty {
                VStack(spacing: 10) {
                    emptyState
                    macAccounts
                }
                .padding(12)
            } else {
                ForEach(model.projects) { project in
                    let open = project.id == model.selectedProject?.id && !folded
                    bar(project, open: open)
                    if open {
                        VStack(alignment: .leading, spacing: 10) { overview(project) }
                            .padding(12)
                            .background(CompanionColor.signal.opacity(0.03))
                    }
                    Rectangle().fill(CompanionColor.hairline).frame(height: 1)
                }
            }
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

    /// One line on an app's chosen environment, for its folded bar.
    private func summary(_ project: CompanionProject) -> (level: StatusLevel, text: String) {
        let status = model.status(for: project)
        guard model.refreshErrors[project.id] == nil, let environment = model.environment(for: project.id) else {
            return (status.level, status.headline)
        }
        let state = EnvironmentStatus.evaluate(environment, projectName: project.displayName)
        // Another environment's trouble still marks the app, named with its environment.
        let worst = model.snapshot(for: project.id)?.environments
            .flatMap { EnvironmentStatus.evaluate($0, projectName: project.displayName).issues }
            .max { $0.level < $1.level }
        if let worst, worst.level > state.level { return (worst.level, worst.title) }
        // Failing tests mark the app even when every environment is fine.
        if let top = status.issues.first, top.level > state.level { return (top.level, top.title) }
        var text = (state.issues.first?.title ?? state.label.lowercased())
            .replacingOccurrences(of: " in \(environment.name)", with: "")
        if state.level == .good, let check = environment.appCheck { text += " · \(check.latencyMs) ms" }
        return (max(status.level, state.level), text)
    }

    private func bar(_ project: CompanionProject, open: Bool) -> some View {
        let summary = summary(project)
        return HStack(spacing: 6) { Button {
            if project.id == model.selectedProject?.id {
                folded.toggle()
            } else {
                model.selectedProjectID = project.id
                folded = false
            }
        } label: {
            HStack(spacing: 10) {
                ProjectLogo(project: project, size: 30)
                VStack(alignment: .leading, spacing: 2) {
                    Text(project.displayName)
                        .font(.system(size: 14, weight: .semibold)).foregroundStyle(.white)
                        .lineLimit(1).truncationMode(.middle)
                    // An open app says all of this below; its bar keeps the symbol only.
                    if !open {
                        Text(summary.text)
                            .font(.terminal(11))
                            .foregroundStyle(summary.level > .unknown ? summary.level.color : CompanionColor.muted)
                            .lineLimit(2).multilineTextAlignment(.leading)
                    }
                }
                Spacer(minLength: 4)
                Image(systemName: open ? "chevron.up" : "chevron.down")
                    .font(.system(size: 9, weight: .bold)).foregroundStyle(CompanionColor.muted)
            }
            .padding(.leading, 12)
            .padding(.vertical, 9)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .clickTargetCursor()
        .accessibilityLabel("\(project.displayName): \(summary.text)")
        .accessibilityValue(open ? "Expanded" : "Collapsed")
        if open {
            Button { showDetails(project) } label: { Image(systemName: "macwindow") }
                .buttonStyle(CompanionIconButtonStyle())
                .accessibilityLabel("Open details")
                .help("Open \(project.displayName) details")
        } }
        .padding(.trailing, 12)
        .background(alignment: .bottom) {
            // A troubled app glows along the bottom edge of its bar.
            if summary.level > .unknown {
                ZStack(alignment: .bottom) {
                    LinearGradient(colors: [summary.level.color.opacity(0.16), .clear], startPoint: .bottom, endPoint: .top)
                    LinearGradient(colors: [summary.level.color, summary.level.color.opacity(0)],
                                   startPoint: .leading, endPoint: .trailing)
                        .frame(height: 2)
                    ScanLine(color: summary.level.color)
                }
                .allowsHitTesting(false)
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

    /// Who this Mac is signed in as for the chosen environment's cloud, with any
    /// project access problem beside it. The cloud is named here only when no
    /// environment tab already shows it.
    @ViewBuilder
    private func cloudLine(_ project: CompanionProject, namesCloud: Bool) -> some View {
        if let hosting = hosting(project) {
            let cloud = ProviderLogo.displayName(for: hosting.provider)
            let state = accessState(hosting.needs)
            // The account this project chose comes first. Without one, this Mac's own login is what gets used.
            let chosen = model.signIns[project.id]?.state(forCloud: cloud)
            let account: String? = switch chosen?.state {
            case .signedIn(let name): name
            case .signInNeeded(let name): name ?? "not signed in"
            case .noAccount, nil:
                // Named as this Mac's login, because the project chose none of its own.
                model.cloudAccounts?.account(for: cloud).map { account in
                    if case .signedIn = account { Self.identity(account) + " (this Mac)" } else { Self.identity(account) }
                }
            }
            let signedIn = if case .signedIn = chosen?.state { true } else { false }
            // Only a known problem is worth words here.
            let status = ConnectionNeed.combinedStatus(hosting.needs)
            HStack(spacing: 4) {
            Button {
                showConnections(project, provider: hosting.needs.first?.provider ?? hosting.provider)
            } label: {
                let problem = status == nil || status == .verified ? nil : state.title
                let parts = [namesCloud ? cloud : nil, account].compactMap { $0 }
                // Held open while the sign-in is read, so nothing below it moves.
                if namesCloud || problem != nil || ["Google Cloud", "AWS", "Azure"].contains(cloud) { HStack(spacing: 6) {
                    if namesCloud {
                        ProviderLogo(provider: hosting.provider, size: 16)
                    } else {
                        Image(systemName: "person.fill").font(.system(size: 10)).foregroundStyle(CompanionColor.muted)
                    }
                    (Text(verbatim: parts.joined(separator: " · ")).foregroundStyle(CompanionColor.text)
                        + Text(problem.map { (parts.isEmpty ? "" : " · ") + $0 } ?? "").foregroundStyle(state.color))
                        .font(.terminal(11))
                        .lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 0)
                }
                .frame(height: 16)
                .contentShape(Rectangle()) }
            }
            .buttonStyle(.plain)
            .clickTargetCursor()
            .help("Runs on \(cloud). Click to manage access.")
            if signedIn, let login = chosen?.login {
                Button {
                    Task { await model.signOut(projectID: project.id, provider: login) }
                } label: {
                    Image(systemName: "rectangle.portrait.and.arrow.right").font(.system(size: 10))
                        .foregroundStyle(CompanionColor.muted).frame(width: 18, height: 16).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .clickTargetCursor()
                .disabled(model.signInWork[project.id] != nil)
                .accessibilityLabel("Sign out of \(cloud)")
                .help("Sign out of \(cloud) on this Mac")
            }
            }
        }
    }

    /// The cloud this environment needs a person to sign in to, if any.
    private func signInNeeded(_ project: CompanionProject) -> (cloud: String, login: String)? {
        guard let hosting = hosting(project) else { return nil }
        let cloud = ProviderLogo.displayName(for: hosting.provider)
        guard let chosen = model.signIns[project.id]?.state(forCloud: cloud), case .signInNeeded = chosen.state else { return nil }
        return (cloud, chosen.login)
    }

    @ViewBuilder
    private func overview(_ project: CompanionProject) -> some View {
        let snapshot = model.snapshot(for: project.id)
        let status = model.status(for: project)
        let tabbed = (snapshot?.environments.count ?? 0) > 1
        if let snapshot, tabbed {
            EnvironmentTabs(model: model, snapshot: snapshot)
        }
        cloudLine(project, namesCloud: !tabbed)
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

    /// A running site is the normal case, so it gets one quiet line. The large
    /// slot is kept for the single most important thing to look at, if any.
    @ViewBuilder
    private func health(_ project: CompanionProject, _ environment: EnvironmentSnapshot) -> some View {
        let state = EnvironmentStatus.evaluate(environment, projectName: project.displayName)
        let waiting = isRefreshing && (environment.observation?.health == .stale ||
            (environment.observation == nil && environment.publicEndpointHealth == nil))
        let failedDeploy = model.activity[project.id]?.events.first { $0.status != nil }
            .flatMap { $0.status == .failed ? $0 : nil }
        let siteDown = environment.publicEndpointHealth?.contains { !$0.ok } == true
        // Without the sign-in Hypervibe cannot look, so it outranks everything but a site visitors cannot reach.
        if !siteDown, let needed = signInNeeded(project) {
            let working = model.signInWork[project.id] != nil
            attention(working ? "Finish in your browser" : "Sign in to \(needed.cloud)",
                tone: CompanionColor.warning, more: 0) {
                Button(working ? "Waiting…" : "Sign in ↗") {
                    Task { await model.signIn(projectID: project.id, provider: needed.login) }
                }
                .buttonStyle(CompanionActionButtonStyle(tone: CompanionColor.warning))
                .clickTargetCursor()
                .disabled(working)
            }
            .help(model.signInErrors[project.id] ?? "Opens \(needed.cloud)'s own sign-in page. Hypervibe keeps you signed in on this Mac.")
        } else if !waiting, let issue = state.issues.first {
            attention(
                // The tab or the bar already names the environment.
                issue.id.hasSuffix("|check-failed") ? "Hypervibe couldn't check this environment"
                    : issue.title.replacingOccurrences(of: " in \(environment.name)", with: ""),
                tone: state.level.tone, more: state.issues.count - 1
            ) {
                if let prompt = issue.chatPrompt {
                    CopyPromptButton(prompt: prompt, title: "Copy fix request")
                        .labelStyle(.iconOnly)
                        .buttonStyle(CompanionIconButtonStyle())
                }
            }
        } else if !waiting, let group = model.activity[project.id]?.tests?
            .first(where: { $0.summary?.needsAttention == true }), let run = group.summary {
            attention("\(group.title): \(run.label.lowercased())", tone: CompanionColor.warning, more: 0) {
                Link(destination: run.url) { Image(systemName: "arrow.up.right") }
                    .buttonStyle(CompanionIconButtonStyle())
                    .clickTargetCursor()
                    .accessibilityLabel("Open the run")
                    .help("Open \(run.workflow) in GitHub Actions")
            }
        } else if !waiting, let failedDeploy {
            attention("The latest deploy failed", tone: CompanionColor.failure, more: 0) {
                if let url = failedDeploy.url {
                    Link(destination: url) { Text("Open the run ↗") }
                        .buttonStyle(CompanionActionButtonStyle(tone: CompanionColor.failure))
                        .clickTargetCursor()
                }
            }
        }
        let down = environment.publicEndpointHealth?.contains { !$0.ok } == true
        HStack(spacing: 8) {
            // A site that is down is already announced above; only good news gets a mark.
            if !waiting, !down, environment.appCheck != nil {
                Text("✓").font(.terminal(12, weight: .bold)).foregroundStyle(CompanionColor.signal)
            }
            if let url = environment.appURL, let host = url.host() {
                Link(destination: url) {
                    HStack(spacing: 4) {
                        Text(host).truncationMode(.middle).lineLimit(1)
                        Image(systemName: "arrow.up.right").font(.system(size: 9, weight: .semibold))
                    }
                    .foregroundStyle(CompanionColor.text)
                }
                .layoutPriority(1)
                .help(url.absoluteString)
                .clickTargetCursor()
            } else {
                Text(waiting ? "checking…" : state.label.lowercased()).foregroundStyle(CompanionColor.text)
            }
            Spacer(minLength: 0)
            if waiting {
                Text("checking…")
            } else if let check = environment.appCheck {
                Text("\(check.latencyMs) ms")
            } else if environment.appURL != nil, state.issues.isEmpty {
                Text(state.label.lowercased())
            }
            if !isRefreshing, environment.observation != nil, let snapshot = model.snapshots[project.id] {
                Text("· " + snapshot.generatedAt.formatted(.relative(presentation: .numeric, unitsStyle: .narrow)))
                    .monospacedDigit().lineLimit(1).fixedSize()
            }
        }
        .font(.terminal(11))
        .foregroundStyle(CompanionColor.muted)
        .padding(.horizontal, 12)
        .frame(height: 34)
        .companionCardSurface()
    }

    private func attention<Action: View>(
        _ title: String, tone: Color, more: Int, @ViewBuilder action: () -> Action
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 13)).foregroundStyle(tone).padding(.top, 2)
                    .accessibilityHidden(true)
                Text(title)
                    .font(.system(size: 15, weight: .semibold)).foregroundStyle(.white)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                action()
            }
            if more > 0 {
                Text("+\(more) more in details").font(.terminal(11)).foregroundStyle(CompanionColor.muted)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .companionCardSurface(border: tone.opacity(0.5))
    }

    private func activity(_ project: CompanionProject) -> some View {
        let activity = model.activity[project.id]
        let deploy = activity?.events.first { $0.status != nil }
        let merge = activity?.events.first { $0.status == nil }
        let tests = (activity?.tests ?? []).filter { $0.summary != nil }
        return Group {
            if deploy != nil || merge != nil || !tests.isEmpty {
                VStack(spacing: 0) {
                    if let deploy { eventRow("Deploy", event: deploy) }
                    ForEach(tests) { group in
                        if let run = group.summary {
                            if deploy != nil || group.id != tests.first?.id {
                                Rectangle().fill(CompanionColor.hairline).frame(height: 1)
                            }
                            testRow(group.title, run: run)
                        }
                    }
                    if deploy != nil || !tests.isEmpty, merge != nil {
                        Rectangle().fill(CompanionColor.hairline).frame(height: 1)
                    }
                    if let merge { eventRow("Merge", event: merge) }
                }
                .padding(.horizontal, 12)
                .companionCardSurface()
            }
        }
    }

    private func testRow(_ title: String, run: ProjectActivity.TestRun) -> some View {
        Link(destination: run.url) {
            HStack(spacing: 9) {
                Text(title).eyebrow().lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 0)
                Text(run.label.lowercased()).font(.terminal(11))
                    .foregroundStyle(run.needsAttention ? CompanionColor.warning : CompanionColor.muted)
                    .layoutPriority(1)
                Image(systemName: "arrow.up.right").font(.caption).foregroundStyle(.tertiary)
            }
            .lineLimit(1)
            .frame(height: 34)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .clickTargetCursor()
        .help("\(title) · Open \(run.workflow) in GitHub Actions")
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
            Text("~/").font(.terminal(13, weight: .bold)).foregroundStyle(CompanionColor.signal)
                .accessibilityHidden(true)
            Wordmark()
            updateControl
            Spacer()
            Button(action: showProjectSetup) { Image(systemName: "plus") }
                .buttonStyle(CompanionIconButtonStyle())
                .accessibilityLabel("Add project")
                .help("Add project")
            if model.selectedProject != nil {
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

/// A soft band of light sweeping along a troubled app's bar, like a scanner.
private struct ScanLine: View {
    let color: Color
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var swept = false

    var body: some View {
        GeometryReader { proxy in
            // A short trailing glow behind a hard leading edge.
            HStack(spacing: 0) {
                LinearGradient(colors: [.clear, color.opacity(0.22)], startPoint: .leading, endPoint: .trailing)
                Rectangle().fill(color.opacity(0.95)).frame(width: 1.5)
            }
            .frame(width: 36)
            .offset(x: swept ? proxy.size.width : -36)
        }
        .clipped()
        .opacity(reduceMotion ? 0 : 1)
        .onAppear {
            guard !reduceMotion else { return }
            withAnimation(.linear(duration: 2.6).delay(0.6).repeatForever(autoreverses: false)) { swept = true }
        }
    }
}

/// One tab per environment, each with the mark of the cloud it runs on.
struct EnvironmentTabs: View {
    @ObservedObject var model: CompanionAppModel
    let snapshot: ProjectSnapshot

    var body: some View {
        let current = model.environment(for: snapshot.projectID)
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 0) {
                ForEach(snapshot.orderedEnvironments) { environment in
                    let on = environment.id == current?.id
                    Button {
                        model.selectEnvironment(environment.releaseKey, for: snapshot.projectID)
                    } label: {
                        HStack(spacing: 5) {
                            if let provider = environment.resources.first(where: { $0.kind == .service })?.desiredProvider {
                                ProviderLogo(provider: provider, size: 13)
                            }
                            Text(environment.name).font(.terminal(11, weight: .medium))
                            let checked = EnvironmentStatus.evaluate(environment, projectName: snapshot.projectName).level
                            let provider = environment.resources.first(where: { $0.kind == .service })?.desiredProvider
                            let needsSignIn = if case .signInNeeded = provider.flatMap({
                                model.signIns[snapshot.projectID]?.state(forCloud: ProviderLogo.displayName(for: $0))
                            })?.state { true } else { false }
                            let level = needsSignIn ? max(checked, .attention) : checked
                            if level > .unknown {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .font(.system(size: 9)).foregroundStyle(level.color)
                                    .accessibilityLabel(level == .down ? "down" : "needs attention")
                            }
                        }
                        .foregroundStyle(on ? CompanionColor.signal : CompanionColor.muted)
                        .padding(.horizontal, 9)
                        .frame(height: 28)
                        .overlay(alignment: .bottom) {
                            Rectangle().fill(on ? CompanionColor.signal : .clear).frame(height: 2)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .clickTargetCursor()
                    .accessibilityAddTraits(on ? .isSelected : [])
                }
            }
        }
        .background(alignment: .bottom) { Rectangle().fill(CompanionColor.hairline).frame(height: 1) }
    }
}
