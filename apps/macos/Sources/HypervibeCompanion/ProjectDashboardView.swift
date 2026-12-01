import AppKit
import HypervibeCompanionCore
import SwiftUI

struct ProjectDashboardView: View {
    @Environment(\.openWindow) private var openWindow
    @State private var checkDetailsExpanded = false
    @State private var recentRunsExpanded = false
    /// Opens by itself when something still needs connecting.
    @State private var connectionsExpanded: Bool?
    @State private var githubExpanded = false
    @State private var copiedPromptID: String?

    let project: CompanionProject
    let status: ProjectStatus
    let snapshot: ProjectSnapshot?
    /// nil until Hypervibe has answered; an empty list means nothing is needed.
    let connections: [ConnectionNeed]?
    let refreshError: String?
    @Binding var selectedEnvironment: String?

    var body: some View {
        VStack(spacing: 0) {
            if let snapshot, snapshot.environments.count > 1 {
                environmentTabs(snapshot)
                Divider()
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let snapshot, let environment = selectedEnvironment(in: snapshot) {
                        let summary = EnvironmentSummary.evaluate(
                            environment,
                            projectName: snapshot.projectName
                        )
                        if summary.level == .unknown, let refreshError {
                            cannotCheckCard(refreshError, lastChecked: snapshot.generatedAt)
                        } else {
                            summaryCard(summary, environment: environment, runs: snapshot.recentRuns)
                        }
                        resourcesCard(environment)
                        moreCard(environment, snapshot: snapshot)
                    } else {
                        projectStatusCard
                        if let snapshot {
                            moreCard(nil, snapshot: snapshot)
                        }
                    }
                }
                .padding(12)
            }
        }
    }

    // MARK: Environments

    private func selectedEnvironment(in snapshot: ProjectSnapshot) -> EnvironmentSnapshot? {
        if let name = selectedEnvironment,
            let chosen = snapshot.environments.first(where: { $0.name == name }) {
            return chosen
        }
        // Start on the environment people use, not whichever sorts first.
        return snapshot.environments.first(where: \.isPrimary)
            ?? snapshot.environments.first(where: \.isProductionTarget)
            ?? snapshot.environments.first
    }

    private func environmentTabs(_ snapshot: ProjectSnapshot) -> some View {
        let selected = selectedEnvironment(in: snapshot)?.name
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
                ForEach(snapshot.environments) { environment in
                    let status = EnvironmentStatus.evaluate(
                        environment,
                        projectName: snapshot.projectName
                    )
                    let isSelected = environment.name == selected
                    Button {
                        selectedEnvironment = environment.name
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: status.level.systemImage)
                                .font(.caption)
                                .foregroundStyle(status.level.color)
                            Text(environment.name)
                                .font(.callout.weight(isSelected ? .semibold : .regular))
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(
                            Capsule().fill(Color.primary.opacity(isSelected ? 0.12 : 0))
                        )
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("\(environment.name), \(status.label)")
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                    .help("\(environment.name): \(status.label)")
                    .clickTargetCursor()
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
        }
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

            if let refreshError {
                Label(
                    "Couldn't refresh, so this is the last known status. \(refreshError)",
                    systemImage: StatusLevel.attention.systemImage
                )
                .font(.callout)
                .foregroundStyle(CompanionColor.warning)
                .fixedSize(horizontal: false, vertical: true)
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
                    Text("Paste a fix prompt into Claude or Codex to get it sorted.")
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
            Text("Paste the review prompt into Claude or Codex. Nothing changes until you approve it there.")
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
                Text("Paste this into Claude or Codex to get it sorted.")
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
        .help("Copies a request to paste into Claude or Codex:\n\(prompt)")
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
            ForEach(environment.resources) { resource in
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
            if let url = service?.preferredURL, let host = url.host() {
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

    private func moreCard(
        _ environment: EnvironmentSnapshot?,
        snapshot: ProjectSnapshot
    ) -> some View {
        let runs = snapshot.recentRuns.filter {
            environment == nil || $0.environment == nil || $0.environment == environment?.name
        }
        // Only what this environment uses; needs with no environment apply to all.
        let needs = connections?.filter {
            environment == nil || $0.environments.isEmpty || $0.environments.contains(environment?.name ?? "")
        }
        return VStack(alignment: .leading, spacing: 4) {
            if !runs.isEmpty {
                recentRunsSection(runs)
                Divider()
            }
            connectionsSection(needs)
            if let environment, let observation = environment.observation {
                Divider()
                checkDetailsSection(environment, observation: observation)
            }
            Divider()
            githubSection(snapshot.github)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .companionCardSurface(cornerRadius: 12)
    }

    /// The evidence behind the headline, for when someone wants to know how
    /// Hypervibe knows.
    private func checkDetailsSection(
        _ environment: EnvironmentSnapshot,
        observation: ObservationSummary
    ) -> some View {
        FoldingSection(title: "How it was checked", isExpanded: $checkDetailsExpanded) {
            EmptyView()
        } content: {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(environment.publicEndpointHealth ?? []) { check in
                    Label(
                        endpointHealthSummary(check),
                        systemImage: check.ok ? "heart.fill" : "heart.slash.fill"
                    )
                    .foregroundStyle(check.ok ? CompanionColor.success : Color.red)
                }
                if let checkedAt = observation.latestSuccessfulAt {
                    Label(
                        "Cloud settings compared \(checkedAt.formatted(.relative(presentation: .named)))",
                        systemImage: "clock"
                    )
                }
                if !observation.blockedProviders.isEmpty {
                    Label(
                        "Needs access: \(observation.blockedProviders.joined(separator: ", "))",
                        systemImage: "lock"
                    )
                    .foregroundStyle(CompanionColor.warning)
                }
                if observation.unmanagedCount > 0 {
                    Label(
                        "\(observation.unmanagedCount) found in your cloud account that Hypervibe didn't set up",
                        systemImage: "questionmark.diamond"
                    )
                }
                if let infrastructureStatus = observation.infrastructureStatus {
                    Label(infrastructureStatus, systemImage: "server.rack")
                    if observation.workers == nil {
                        Text("Worker status not observed on this cloud.")
                    } else if observation.workers?.isEmpty == true {
                        Text("No background workers configured.")
                    }
                }
                if let facts = observation.partialEvidence {
                    Label("Partly checked", systemImage: "exclamationmark.magnifyingglass")
                    ForEach(facts, id: \.self) { fact in
                        Text(fact)
                    }
                }
                Text("Spec revision \(environment.specRevision)")
                    .foregroundStyle(.tertiary)
            }
            .font(.caption)
            .foregroundStyle(.secondary)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func endpointHealthSummary(_ check: PublicEndpointHealth) -> String {
        let status = check.status.map { "HTTP \($0)" } ?? (check.ok ? "responded" : "no response")
        let checked = check.checkedAt.formatted(.relative(presentation: .named))
        return "\(check.url.host() ?? check.service): \(status) in \(check.latencyMs) ms, \(checked)"
    }

    private func recentRunsSection(
        _ runs: [RecentRunSummary]
    ) -> some View {
        FoldingSection(title: "Recent activity", isExpanded: $recentRunsExpanded) {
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

    private func latestRunSummary(_ run: RecentRunSummary) -> String {
        var parts = ["\(run.type) \(run.status.title.lowercased())"]
        if let when = run.completedAt ?? run.startedAt {
            parts.append(when.formatted(.relative(presentation: .named)))
        }
        return parts.joined(separator: " · ")
    }

    /// Only the accounts this environment needs, and whether this Mac has each.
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
        return FoldingSection(title: "Connections", isExpanded: expanded) {
            if answered == nil {
                Text("Not checked yet")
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
                        "GitHub access is not connected on this Mac. Use credentials you control, or ask chat for an owner handoff.",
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
