import AppKit
import HypervibeCompanionCore
import SwiftUI

struct ProjectDashboardView: View {
    @Environment(\.openWindow) private var openWindow
    @State private var recentRunsExpanded = false
    /// Opens by itself when something still needs connecting.
    @State private var connectionsExpanded: Bool?
    @State private var githubExpanded = false
    @State private var costsExpanded = false
    @State private var actionsUsage: ActionsUsage?
    @State private var accountsExpanded = false
    @State private var showAllEvents = false
    @State private var copiedPromptID: String?

    let project: CompanionProject
    let status: ProjectStatus
    let snapshot: ProjectSnapshot?
    /// nil until Hypervibe has answered; an empty list means nothing is needed.
    let connections: [ConnectionNeed]?
    let activity: ProjectActivity?
    let loadUsage: () async throws -> ActionsUsage
    let loadAccounts: () async throws -> CloudAccounts
    let refreshError: String?
    @Binding var selectedEnvironment: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let snapshot {
                    if let refreshError {
                        cannotCheckCard(refreshError, lastChecked: snapshot.generatedAt)
                    }
                    if snapshot.environments.isEmpty {
                        projectStatusCard
                    } else {
                        health(snapshot)
                    }
                    if let activity { activityCard(activity) }
                    moreCard(snapshot: snapshot)
                } else {
                    projectStatusCard
                }
            }
            .padding(12)
        }
    }

    private func health(_ snapshot: ProjectSnapshot) -> some View {
        let ordered = snapshot.environments.sorted {
            if $0.isPrimary != $1.isPrimary { return $0.isPrimary }
            return $0.isProductionTarget && !$1.isProductionTarget
        }
        return VStack(alignment: .leading, spacing: 6) {
            Text("Health").font(.headline)
            ForEach(ordered) { environment in
                let state = EnvironmentStatus.evaluate(environment, projectName: snapshot.projectName)
                let expanded = selectedEnvironment == environment.name
                let level: StatusLevel = refreshError == nil ? state.level : .unknown
                HStack(spacing: 10) {
                    Button {
                        selectedEnvironment = expanded ? nil : environment.name
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: level.systemImage)
                                .foregroundStyle(level.color)
                            Text(environment.name).font(.body.weight(.medium)).lineLimit(1)
                            Spacer(minLength: 4)
                            Text(refreshError == nil ? state.label : "Last known")
                                .font(.callout)
                                .foregroundStyle(level.color)
                            Image(systemName: expanded ? "chevron.down" : "chevron.right")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        .padding(.vertical, 6)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityValue(expanded ? "Expanded" : "Collapsed")
                    .help("Show service health and deployment options for \(environment.name)")
                    .clickTargetCursor()
                    if let url = environment.appURL {
                        Link(destination: url) { Image(systemName: "arrow.up.right.square") }
                            .accessibilityLabel("Open \(environment.name)")
                            .help("Open \(url.host() ?? environment.name)")
                            .clickTargetCursor()
                    }
                }
                if expanded {
                    let summary = EnvironmentSummary.evaluate(environment, projectName: snapshot.projectName)
                    if refreshError == nil {
                        summaryCard(summary, environment: environment, runs: snapshot.recentRuns)
                        resourcesCard(environment)
                    }
                }
            }
        }
        .padding(12)
        .companionCardSurface(cornerRadius: 12)
    }

    private func activityCard(_ activity: ProjectActivity) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Recent activity").font(.headline)
                Spacer()
                if activity.events.count > 4 {
                    Button(showAllEvents ? "Show less" : "Show all") { showAllEvents.toggle() }
                        .buttonStyle(.link)
                }
            }
            ForEach(activity.events.prefix(showAllEvents ? activity.events.count : 4)) { event in
                HStack(spacing: 8) {
                    Image(systemName: event.status?.systemImage ?? "arrow.triangle.merge")
                        .foregroundStyle(event.status?.color ?? Color.secondary)
                        .frame(width: 16)
                    if let url = event.url {
                        Link(event.title, destination: url)
                            .help(event.title)
                            .clickTargetCursor()
                    } else {
                        Text(event.title)
                    }
                    Spacer(minLength: 4)
                    Text(event.date, style: .relative)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize()
                }
                .lineLimit(1)
                .font(.callout)
            }
            if activity.events.isEmpty && activity.unavailable.isEmpty {
                Text("No recent merges or deployments.").foregroundStyle(.secondary)
            }
            ForEach(activity.unavailable, id: \.self) { source in
                Text("\(source) unavailable").font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .companionCardSurface(cornerRadius: 12)
    }

    // MARK: Is it OK, and what needs me

    private func summaryCard(
        _ summary: EnvironmentSummary,
        environment: EnvironmentSnapshot,
        runs: [RecentRunSummary]
    ) -> some View {
        let facts = heroFacts(environment, runs: runs)
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 11) {
                Image(systemName: summary.level.systemImage)
                    .font(.system(size: 28))
                    .foregroundStyle(summary.level.color)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(summary.headline)
                        .font(.title3.weight(.semibold))
                        .fixedSize(horizontal: false, vertical: true)
                    if let host = summary.appURL?.host() {
                        Text(host)
                            .font(.callout)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .textSelection(.enabled)
                    }
                    if !facts.isEmpty {
                        Text(facts.joined(separator: "  ·  "))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
                if let url = summary.appURL {
                    Link(destination: url) {
                        Label("Open app", systemImage: "arrow.up.right")
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .help("Open \(url.absoluteString)")
                    .clickTargetCursor()
                }
            }

            ForEach(honestyNotes(environment), id: \.self) { note in
                Text(note)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }

            if !summary.issues.isEmpty {
                Divider()
                ForEach(summary.issues) { issue in
                    let isChanges = !summary.changes.isEmpty || summary.unnamedChangeCount > 0
                    issueRow(issue, showsTitle: !summary.headlineStatesTheIssue)
                    if isChanges, issue.id.hasSuffix("|changes") {
                        changeList(summary)
                    }
                }
                // The change list carries its own instruction.
                if !summary.headlineStatesTheIssue,
                    summary.issues.contains(where: { !$0.id.hasSuffix("|changes") }) {
                    Text("Paste a fix prompt into your coding agent to get it sorted.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .companionCardSurface(cornerRadius: 12)
    }

    /// Small true things worth a glance: how fast it answered, when it last shipped.
    private func heroFacts(_ environment: EnvironmentSnapshot, runs: [RecentRunSummary]) -> [String] {
        var facts: [String] = []
        // A cached answer from an earlier launch is not how fast it is now.
        if environment.observation?.health != .stale,
            let check = environment.publicEndpointHealth?.first(where: \.ok) {
            facts.append("Answered in \(check.latencyMs) ms")
        }
        let deploy = runs.first {
            $0.environment == environment.name && $0.status == .succeeded
                && $0.type.localizedCaseInsensitiveContains("deploy")
        }
        if let when = deploy?.completedAt ?? deploy?.startedAt {
            facts.append("Deployed \(when.formatted(.relative(presentation: .named)))")
        }
        return facts
    }

    /// Limits on what was checked. Shown only when they apply, so the headline
    /// is never read as saying more than Hypervibe saw.
    private func honestyNotes(_ environment: EnvironmentSnapshot) -> [String] {
        guard let observation = environment.observation else { return [] }
        var notes: [String] = []
        if !environment.uncheckedServices.isEmpty {
            notes.append("No public response verified for " + environment.uncheckedServices.joined(separator: ", ") + ".")
        }
        if observation.engine == "opentofu" {
            notes.append("Cloud settings aren't compared from here. Ask chat to check for pending changes.")
        }
        if let facts = observation.partialEvidence, !facts.isEmpty {
            notes.append("Partly checked: " + facts.joined(separator: " "))
        }
        if observation.unmanagedCount > 0 {
            notes.append("\(observation.unmanagedCount) found in your cloud account that Hypervibe didn't set up.")
        }
        return notes
    }

    /// The app could not reach Hypervibe, so nothing on screen is current.
    private func cannotCheckCard(_ reason: String, lastChecked: Date) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 11) {
                Image(systemName: StatusLevel.attention.systemImage)
                    .font(.system(size: 28))
                    .foregroundStyle(StatusLevel.attention.color)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text("Can't check right now")
                        .font(.title3.weight(.semibold))
                    Text(reason)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                    Text("Below is what was set up when last checked, \(lastChecked.formatted(.relative(presentation: .named))).")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .companionCardSurface(cornerRadius: 12)
    }

    /// Each waiting change, by name, with Hypervibe's reason for it.
    private func changeList(_ summary: EnvironmentSummary) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            ForEach(Array(summary.changes.enumerated()), id: \.offset) { _, change in
                HStack(alignment: .firstTextBaseline, spacing: 7) {
                    Image(systemName: change.systemImage)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .frame(width: 14)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(change.title)
                            .font(.callout.weight(.medium))
                        + Text("  \(change.kindTitle) on \(ProviderLogo.displayName(for: change.provider))")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        ForEach(change.reasons, id: \.self) { reason in
                            Text(change.reasons.count > 1 ? "• \(reason)" : reason)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                                .textSelection(.enabled)
                        }
                        if !change.settings.isEmpty {
                            Text("Settings: \(change.settings.joined(separator: ", "))")
                                .font(.caption)
                                .foregroundStyle(.tertiary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            }
            if summary.unnamedChangeCount > 0 {
                Text(summary.changes.isEmpty
                    ? "Hypervibe didn't list them here. The review prompt asks chat to explain each one."
                    : "…and \(summary.unnamedChangeCount) more that chat can explain.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Text("Paste the review prompt into your coding agent. Nothing changes until you approve it there.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.leading, 22)
    }

    /// Shown before a project has anything to look at.
    private var projectStatusCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 11) {
                Image(systemName: status.level.systemImage)
                    .font(.system(size: 26))
                    .foregroundStyle(status.level.color)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(status.headline)
                        .font(.title3.weight(.semibold))
                        .fixedSize(horizontal: false, vertical: true)
                    if let detail = status.detail {
                        Text(detail)
                            .font(.callout)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
            }
            if snapshot == nil, project.readiness == .uninitialized {
                copyPromptButton(id: "starter", prompt: ChatPrompts.starter, title: "Copy starter prompt")
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .companionCardSurface(cornerRadius: 12)
    }

    private func issueRow(_ issue: StatusIssue, showsTitle: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            if showsTitle {
                Image(systemName: issue.level.systemImage)
                    .font(.caption)
                    .foregroundStyle(issue.level.color)
                Text(issue.title)
                    .font(.callout)
                    .fixedSize(horizontal: false, vertical: true)
            } else if !issue.id.hasSuffix("|changes") {
                Text("Paste this into your coding agent to get it sorted.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 4)
            if let prompt = issue.chatPrompt {
                copyPromptButton(
                    id: issue.id,
                    prompt: prompt,
                    title: issue.id.hasSuffix("|changes") ? "Copy review prompt" : "Copy fix prompt"
                )
            }
        }
    }

    private func copyPromptButton(id: String, prompt: String, title: String) -> some View {
        Button {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(prompt, forType: .string)
            copiedPromptID = id
        } label: {
            Label(
                copiedPromptID == id ? "Copied" : title,
                systemImage: copiedPromptID == id ? "checkmark" : "doc.on.doc"
            )
        }
        .controlSize(.small)
        .help("Copies a request to paste into your coding agent:\n\(prompt)")
        .clickTargetCursor()
    }

    // MARK: What this environment is made of

    private func resourcesCard(_ environment: EnvironmentSnapshot) -> some View {
        let hasService = environment.resources.contains { $0.kind == .service }
        let workers = environment.observation?.workers ?? []
        return VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 8) {
                Text("What's in \(environment.name)")
                    .font(.headline)
                    .lineLimit(1)
                Spacer()
                if hasService {
                    Button {
                        showVariables(environment: environment.name)
                    } label: {
                        Label("Variables", systemImage: "key")
                    }
                    .controlSize(.small)
                    .help("See runtime variables and secrets, with values hidden")
                    .clickTargetCursor()
                }
                if hasService, environment.isProductionTarget {
                    Button {
                        showProductionDeployment(environment: environment.name)
                    } label: {
                        Label("Deploy…", systemImage: "paperplane.fill")
                    }
                    .controlSize(.small)
                    .help("Review and start a production deployment")
                    .clickTargetCursor()
                }
            }
            if environment.resources.isEmpty {
                Text("Nothing is set up here yet.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
            ForEach(environment.resourcesByImportance) { resource in
                resourceRow(resource, environment: environment)
            }
            if !workers.isEmpty {
                Divider()
                Text(environment.observation?.health == .stale || environment.observation?.health == .failed
                    ? "Background workers, as last seen"
                    : "Background workers")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                ForEach(workers) { worker in
                    workerRow(worker)
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .companionCardSurface(cornerRadius: 12)
    }

    private func resourceRow(
        _ resource: ResourceSummary,
        environment: EnvironmentSnapshot
    ) -> some View {
        let service = resource.kind == .service
            ? environment.observation?.service(named: resource.name)
            : nil
        let check = environment.publicEndpointHealth?.first { $0.service == resource.name }
        return HStack(spacing: 9) {
            Image(systemName: resource.kind.systemImage)
                .frame(width: 18)
                .foregroundStyle(.secondary)
                .help(resource.kind.title)
            Text(resource.name)
                .lineLimit(1)
            if let url = check?.url ?? service?.preferredURL, let host = url.host() {
                Link(destination: url) {
                    Text(host)
                        .font(.caption)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                .help("Open \(url.absoluteString)")
                .clickTargetCursor()
            }
            Spacer(minLength: 6)
            if let state = liveState(service: service, check: check, environment: environment) {
                HStack(spacing: 4) {
                    Circle()
                        .fill(state.color)
                        .frame(width: 7, height: 7)
                    Text(state.text)
                        .font(.caption)
                        .foregroundStyle(state.color == .red ? Color.red : .secondary)
                }
                .accessibilityElement(children: .combine)
            }
            ProviderLogo(provider: resource.desiredProvider, size: 20)
        }
        .font(.callout)
    }

    /// What was last seen of a service. Nothing is claimed from a cached answer.
    private func liveState(
        service: ServiceObservation?,
        check: PublicEndpointHealth?,
        environment: EnvironmentSnapshot
    ) -> (text: String, color: Color)? {
        guard environment.observation?.health != .stale else { return nil }
        if check?.ok == false { return ("Not responding", .red) }
        switch service?.status {
        case .failed: return ("Failed", .red)
        case .empty: return ("Not deployed", .secondary)
        case .running: return ("Running", CompanionColor.success)
        default: return check?.ok == true ? ("Running", CompanionColor.success) : nil
        }
    }

    private func workerRow(_ worker: WorkerObservation) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 9) {
            Image(systemName: "gearshape.2")
                .frame(width: 18)
                .foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 2) {
                Text(worker.service)
                    .font(.callout)
                Text(worker.configurationSummary)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if let checkedAt = worker.lastWakeAt {
                    Text("Wake-up check \(checkedAt.formatted(.relative(presentation: .named)))")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 6)
            if let activity = worker.activitySummary {
                Text(activity)
                    .font(.caption)
                    .foregroundStyle(worker.needsAttention ? CompanionColor.warning : .secondary)
            }
        }
    }

    // MARK: Everything else, folded away

    @ViewBuilder
    private func moreCard(snapshot: ProjectSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Access").font(.headline)
            FoldingSection(title: "On this Mac", isExpanded: $accountsExpanded) {
                Text("Default cloud accounts").font(.caption).foregroundStyle(.secondary)
            } content: {
                CloudAccountsView(load: loadAccounts)
            }
            Divider()
            connectionsSection(connections)
        }
        .padding(12)
        .companionCardSurface(cornerRadius: 12)

        VStack(alignment: .leading, spacing: 4) {
            if !snapshot.recentRuns.isEmpty {
                recentRunsSection(snapshot.recentRuns)
                Divider()
            }
            githubSection(snapshot.github)
            if snapshot.github?.repository != nil {
                Divider()
                FoldingSection(title: "GitHub Actions usage", isExpanded: $costsExpanded) {
                    EmptyView()
                } content: {
                    VStack(alignment: .leading) {
                        if let actionsUsage { costsSection(actionsUsage) }
                        else { ProgressView("Checking usage…").controlSize(.small) }
                    }
                    .task {
                        actionsUsage = nil
                        do {
                            let report = try await loadUsage()
                            if !Task.isCancelled { actionsUsage = report }
                        } catch {
                            if !Task.isCancelled { actionsUsage = .unknown(reason: "Couldn’t read account usage. Reopen to retry.") }
                        }
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .companionCardSurface(cornerRadius: 12)
    }

    private func recentRunsSection(
        _ runs: [RecentRunSummary]
    ) -> some View {
        FoldingSection(title: "Hypervibe runs", isExpanded: $recentRunsExpanded) {
            if !recentRunsExpanded, let latest = runs.first {
                Image(systemName: latest.status.systemImage)
                    .font(.caption)
                    .foregroundStyle(latest.status.color)
                Text(latestRunSummary(latest))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        } content: {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(runs.prefix(5))) { run in
                    HStack(spacing: 8) {
                        Image(systemName: run.status.systemImage)
                            .foregroundStyle(run.status.color)
                        Text(run.type.capitalized)
                            .font(.callout)
                            .lineLimit(1)
                        Text(run.status.title.lowercased())
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Spacer()
                        if let when = run.completedAt ?? run.startedAt {
                            Text(when.formatted(.relative(presentation: .named)))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
    }

    private func costsSection(_ usage: ActionsUsage) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            if let caption = usage.caption {
                Text(caption).font(.caption).foregroundStyle(.secondary)
            }
            if case .unknown(let reason) = usage {
                Text(reason).font(.caption).foregroundStyle(.secondary)
            }
            ForEach(usage.lines) { line in
                HStack(alignment: .firstTextBaseline) {
                    Text(line.label).foregroundStyle(.secondary)
                    Spacer()
                    Text(line.value).monospacedDigit()
                }
                .font(.caption)
            }
        }
    }

    private func latestRunSummary(_ run: RecentRunSummary) -> String {
        var parts = ["\(run.type) \(run.status.title.lowercased())"]
        if let when = run.completedAt ?? run.startedAt {
            parts.append(when.formatted(.relative(presentation: .named)))
        }
        return parts.joined(separator: " · ")
    }

    private func connectionsSection(_ answered: [ConnectionNeed]?) -> some View {
        let needs = answered ?? []
        let unsettled = needs.filter { $0.status != .verified }.count
        let expanded = Binding(
            get: { connectionsExpanded ?? (unsettled > 0) },
            set: { connectionsExpanded = $0 }
        )
        var seen = Set<String>()
        let providers = needs.map(\.provider).filter {
            seen.insert(ProviderLogo.displayName(for: $0)).inserted
        }
        return FoldingSection(title: "Project connections", isExpanded: expanded) {
            if answered == nil {
                Text("Check unavailable")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else if unsettled > 0 {
                Text("\(unsettled) \(unsettled == 1 ? "needs" : "need") connecting")
                    .font(.caption)
                    .foregroundStyle(CompanionColor.warning)
            } else if !expanded.wrappedValue {
                // Folded and fine: the logos are the whole story.
                ForEach(providers, id: \.self) { provider in
                    ProviderLogo(provider: provider, size: 16)
                }
            }
        } content: {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(needs) { need in
                    Button {
                        showConnections(provider: need.provider)
                    } label: {
                        connectionRow(need)
                    }
                    .buttonStyle(.plain)
                    .clickTargetCursor()
                }
                if needs.isEmpty {
                    Text(answered == nil
                        ? "Hypervibe hasn't been able to check which accounts this needs."
                        : "Nothing here needs an account connected yet.")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
                Button("Add or manage connections…") {
                    showConnections()
                }
                .controlSize(.small)
                .clickTargetCursor()
            }
        }
    }

    private func connectionRow(_ need: ConnectionNeed) -> some View {
        HStack(spacing: 9) {
            ProviderLogo(provider: need.provider, size: 20)
            VStack(alignment: .leading, spacing: 1) {
                Text(ProviderLogo.displayName(for: need.provider))
                    .font(.callout)
                    .lineLimit(1)
                // What it is for; the exact account or repository is in the tooltip.
                let detail = need.purposes.isEmpty ? (need.scope ?? "") : need.purposes.joined(separator: " · ")
                if !detail.isEmpty {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            Spacer(minLength: 6)
            Label(need.status.title, systemImage: need.status.systemImage)
                .font(.caption)
                .foregroundStyle(need.status.color)
        }
        .contentShape(Rectangle())
        .help(need.scope.map { "For \($0)" } ?? "Manage this connection")
    }

    private func connectionPrompt(_ message: String, provider: String) -> some View {
        HStack {
            Text(message)
                .font(.caption)
                .foregroundStyle(CompanionColor.warning)
            Spacer()
            Button("Connection Options…") { showConnections(provider: provider) }
                .controlSize(.small)
                .clickTargetCursor()
        }
    }

    private func githubSection(_ github: GitHubInfrastructureSummary?) -> some View {
        let githubConnected = (connections ?? []).contains { $0.provider == "github" && $0.status == .verified }

        return FoldingSection(title: "GitHub automation", isExpanded: $githubExpanded) {
            Text(github.map { "\($0.automations.filter(\.enabled).count) on" } ?? "Not set up")
                .font(.caption)
                .foregroundStyle(.secondary)
        } content: {
            VStack(alignment: .leading, spacing: 9) {
                if let github {
                    if let repository = github.repository {
                        Label(repository, systemImage: "shippingbox")
                            .font(.callout)
                    }
                    ForEach(github.automations) { automation in
                        HStack {
                            Image(systemName: automation.enabled ? "checkmark.circle.fill" : "pause.circle")
                                .foregroundStyle(
                                    automation.enabled
                                        ? CompanionColor.success
                                        : Color.secondary
                                )
                            VStack(alignment: .leading, spacing: 2) {
                                Text(automation.id)
                                    .font(.callout.weight(.medium))
                                Text(automation.kind)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            if let cron = automation.cron {
                                Text("\(cron) · \(automation.timezone ?? "UTC")")
                                    .font(.caption.monospaced())
                                    .foregroundStyle(.secondary)
                                    .help("Five-field POSIX cron and IANA timezone")
                            }
                        }
                    }
                    if !github.dependencyFeatures.isEmpty {
                        Label(github.dependencyFeatures.joined(separator: ", "), systemImage: "arrow.triangle.2.circlepath")
                            .font(.caption)
                    }
                    if !github.securityFeatures.isEmpty {
                        Label(github.securityFeatures.joined(separator: ", "), systemImage: "lock.shield")
                            .font(.caption)
                    }
                } else {
                    Text("No GitHub infrastructure is declared. Hypervibe still works for local state and any connected infrastructure providers.")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }

                if github != nil && !githubConnected {
                    connectionPrompt(
                        "Sign in with GitHub to connect this repository.",
                        provider: "github"
                    )
                }
            }
        }
    }

    private func showConnections(provider: String? = nil) {
        let menuPanel = NSApplication.shared.keyWindow
        openWindow(
            id: "connections",
            value: ConnectionWindowRoute(projectID: project.id, provider: provider)
        )
        menuPanel?.orderOut(nil)
    }

    private func showVariables(environment: String, service: String? = nil) {
        let menuPanel = NSApplication.shared.keyWindow
        openWindow(
            id: "variables",
            value: VariableWindowRoute(
                projectID: project.id,
                environment: environment,
                service: service
            )
        )
        menuPanel?.orderOut(nil)
    }

    private func showProductionDeployment(environment: String) {
        let menuPanel = NSApplication.shared.keyWindow
        openWindow(
            id: "production-deployment",
            value: ProductionDeploymentWindowRoute(
                projectID: project.id,
                environment: environment
            )
        )
        menuPanel?.orderOut(nil)
    }
}

/// A section whose whole title row opens and closes it, not just the arrow.
struct FoldingSection<Trailing: View, Content: View>: View {
    let title: String
    @Binding var isExpanded: Bool
    @ViewBuilder var trailing: () -> Trailing
    @ViewBuilder var content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.easeOut(duration: 0.15)) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))
                        .frame(width: 12)
                    Text(title)
                        .font(.headline)
                    Spacer(minLength: 8)
                    trailing()
                }
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")
            .accessibilityHint(isExpanded ? "Closes this section" : "Opens this section")
            .clickTargetCursor()

            if isExpanded {
                content()
                    .padding(.leading, 18)
                    .padding(.bottom, 8)
            }
        }
    }
}

extension StatusLevel {
    /// Shape differs per level so colour is never the only signal.
    var systemImage: String {
        switch self {
        case .good: "checkmark.circle.fill"
        case .unknown: "circle.dashed"
        case .attention: "exclamationmark.triangle.fill"
        case .down: "xmark.octagon.fill"
        }
    }

    var color: Color {
        switch self {
        case .good: CompanionColor.success
        case .unknown: .secondary
        case .attention: CompanionColor.warning
        case .down: .red
        }
    }
}

private extension ConnectionNeed.Status {
    var title: String {
        switch self {
        case .verified: "Connected"
        case .unverified: "Needs checking"
        case .missing: "Not connected"
        }
    }

    var systemImage: String {
        switch self {
        case .verified: "checkmark.circle.fill"
        case .unverified: "questionmark.circle"
        case .missing: "exclamationmark.triangle.fill"
        }
    }

    var color: Color {
        switch self {
        case .verified: CompanionColor.success
        case .unverified, .missing: CompanionColor.warning
        }
    }
}

private extension WaitingChange {
    /// The kind of thing, in the words the rest of the screen uses.
    var kindTitle: String {
        switch kind {
        case "storage": "file storage"
        case "ci": "automatic deploys"
        case "ios": "iPhone app"
        case "repo": "repository"
        case "payment": "payments"
        default: kind.replacingOccurrences(of: "-", with: " ")
        }
    }

    var systemImage: String {
        switch actionType {
        case "create": "plus.circle"
        case "destroy": "minus.circle"
        default: "arrow.triangle.2.circlepath"
        }
    }
}

private extension ResourceKind {
    var title: String {
        switch self {
        case .service: "Service"
        case .database: "Database"
        case .storage: "File storage"
        case .domain: "Domain"
        case .queue: "Queue"
        case .ci: "Automatic checks and deploys"
        case .ios: "iPhone app"
        }
    }

    var systemImage: String {
        switch self {
        case .service: "shippingbox"
        case .database: "cylinder"
        case .storage: "externaldrive"
        case .domain: "globe"
        case .queue: "tray.2"
        case .ci: "arrow.triangle.branch"
        case .ios: "apps.iphone"
        }
    }
}

private extension RecentRunStatus {
    var title: String {
        rawValue.capitalized
    }

    var systemImage: String {
        switch self {
        case .succeeded: "checkmark.circle.fill"
        case .running: "play.circle.fill"
        case .pending: "clock.fill"
        case .failed: "xmark.circle.fill"
        case .blocked: "exclamationmark.octagon.fill"
        case .cancelled: "minus.circle.fill"
        case .unknown: "questionmark.circle"
        }
    }

    var color: Color {
        switch self {
        case .succeeded: CompanionColor.success
        case .running: .blue
        case .pending: CompanionColor.warning
        case .failed, .blocked: .red
        case .cancelled, .unknown: .secondary
        }
    }
}
