import Foundation

/// How urgently something needs the owner's attention, ordered so the worst
/// level of several is their maximum.
public enum StatusLevel: Int, Comparable, Sendable {
    case good
    case unknown
    case attention
    case down

    public static func < (lhs: StatusLevel, rhs: StatusLevel) -> Bool {
        lhs.rawValue < rhs.rawValue
    }
}

/// One thing that needs attention, in plain language, with a prompt the owner
/// can paste into their coding agent. Prompts contain names only.
public struct StatusIssue: Equatable, Identifiable, Sendable {
    public let id: String
    public let level: StatusLevel
    public let title: String
    public let chatPrompt: String?

    public init(id: String, level: StatusLevel, title: String, chatPrompt: String?) {
        self.id = id
        self.level = level
        self.title = title
        self.chatPrompt = chatPrompt
    }
}

public enum ChatPrompts {
    public static let starter =
        "Use Hypervibe to inspect this repository. Tell me what is configured, what you can verify from this Mac, and what I should do next."
}

public struct EnvironmentStatus: Equatable, Sendable {
    public let level: StatusLevel
    public let label: String
    public let issues: [StatusIssue]

    /// Down means visitors cannot reach production. Everything else that needs
    /// dealing with, including a preview that is not loading, is attention.
    public static func evaluate(
        _ environment: EnvironmentSnapshot,
        projectName: String,
        refreshFailed: Bool = false
    ) -> EnvironmentStatus {
        let status = assess(environment, projectName: projectName, refreshFailed: refreshFailed)
        guard environment.production == false, status.level == .down else { return status }
        return EnvironmentStatus(level: .attention, label: status.label, issues: status.issues.map {
            StatusIssue(id: $0.id, level: min($0.level, .attention), title: $0.title, chatPrompt: $0.chatPrompt)
        })
    }

    private static func assess(
        _ environment: EnvironmentSnapshot,
        projectName: String,
        refreshFailed: Bool
    ) -> EnvironmentStatus {
        if refreshFailed {
            return EnvironmentStatus(level: .unknown, label: "Unknown", issues: [])
        }
        let name = environment.name
        // Its address serves another environment on purpose; nothing here is a fault.
        if let target = environment.trafficTarget {
            return EnvironmentStatus(level: .unknown, label: "Paused · visitors go to \(target)", issues: [])
        }
        let health = environment.observation?.health
        let checks = environment.publicEndpointHealth ?? []

        // A cached snapshot describes the last run of the app, not now.
        if health == .stale {
            return EnvironmentStatus(level: .unknown, label: "Not checked yet", issues: [])
        }

        var issues: [StatusIssue] = []
        var downServices = Set<String>()
        for check in checks where !check.ok {
            downServices.insert(check.service)
            let code = check.status.map { " (HTTP \($0))" } ?? ""
            issues.append(
                StatusIssue(
                    id: "\(name)|down|\(check.service)",
                    level: .down,
                    title: "\(check.service) is not responding in \(name)\(code)",
                    chatPrompt: "Use Hypervibe to find out why the \(check.service) service in the \(name) environment of \(projectName) is not responding\(code). Check its status and recent logs, tell me in plain language what went wrong, and suggest a fix."
                )
            )
        }
        for service in environment.observation?.services ?? []
        where health != .failed && service.status == .failed && !downServices.contains(service.name) {
            issues.append(
                StatusIssue(
                    id: "\(name)|failed|\(service.name)",
                    // A background service failing leaves the site itself up.
                    level: environment.resources.contains { $0.kind == .service && $0.name == service.name && $0.isPublic == false }
                        ? .attention : .down,
                    title: "\(service.name) isn't running in \(name)",
                    chatPrompt: "Use Hypervibe to find out why the \(service.name) service in the \(name) environment of \(projectName) failed. Check its status and recent logs, tell me in plain language what went wrong, and suggest a fix."
                )
            )
        }

        var label: String?
        if !issues.isEmpty {
            label = issues.contains { $0.level == .down } ? "Down" : "Needs attention"
        }

        for worker in environment.observation?.workers ?? [] where worker.needsAttention && health != .failed {
            // A failed workload is not a wake-up problem; say which one it is.
            if worker.workloadFailed {
                issues.append(StatusIssue(
                    id: "\(name)|worker|\(worker.service)", level: .attention,
                    title: "\(worker.service) has failed in \(name)",
                    chatPrompt: "Use Hypervibe to inspect the \(worker.service) worker in the \(name) environment of \(projectName). It has failed. Check its status and logs, then explain what needs fixing before making changes."
                ))
                label = label ?? "Worker failed"
            } else {
                issues.append(StatusIssue(
                    id: "\(name)|worker|\(worker.service)", level: .attention,
                    title: "\(worker.service)'s wake-up check needs attention in \(name)",
                    chatPrompt: "Use Hypervibe to inspect the \(worker.service) worker in the \(name) environment of \(projectName). Check its wake-up status and logs, then explain what needs fixing before making changes."
                ))
                label = label ?? "Worker needs attention"
            }
        }

        for (index, alert) in (environment.observation?.alerts ?? []).enumerated() {
            issues.append(StatusIssue(
                id: "\(name)|alert|\(index)", level: .attention, title: "\(alert) in \(name)",
                chatPrompt: "Use Hypervibe to check \(name) in \(projectName). Investigate this alert and explain what needs fixing before making changes. Alert: \(alert)"
            ))
            label = label ?? "Needs attention"
        }

        switch health {
        case .blocked:
            let providers = environment.observation?.blockedProviders ?? []
            let title = providers.isEmpty
                ? "\(name) is waiting for your input"
                : "Hypervibe needs access to \(providers.joined(separator: ", ")) to check \(name)"
            issues.append(
                StatusIssue(
                    id: "\(name)|blocked",
                    level: .attention,
                    title: title,
                    chatPrompt: "Use Hypervibe to check the \(name) environment of \(projectName). Something is blocking it. Tell me what access or input is missing and walk me through fixing it."
                )
            )
            label = label ?? (providers.isEmpty ? "Needs input" : "Needs access")
        case .failed:
            issues.append(
                StatusIssue(
                    id: "\(name)|check-failed",
                    level: .attention,
                    title: "Hypervibe couldn't check \(name)",
                    chatPrompt: "Use Hypervibe to check the status of the \(name) environment of \(projectName). The last check failed. Tell me why and what I should do."
                )
            )
            label = label ?? "Couldn't check"
        case .drifted:
            let count = max(environment.observation?.driftCount ?? 0, 1)
            issues.append(
                StatusIssue(
                    id: EnvironmentSummary.changesIssueID(name),
                    level: .attention,
                    title: "\(count) \(count == 1 ? "change is" : "changes are") waiting in \(name)",
                    chatPrompt: "Use Hypervibe to plan the \(name) environment of \(projectName). Explain in plain language what would change and why, then ask me before applying anything."
                )
            )
            label = label ?? "Changes waiting"
        default:
            break
        }

        if let label {
            return EnvironmentStatus(
                level: issues.map(\.level).max() ?? .attention,
                label: label,
                issues: issues
            )
        }

        // A public address that answered is live, whether or not this Mac has
        // the cloud access needed to compare settings.
        let services = environment.observation?.services ?? []
        if checks.isEmpty, !services.isEmpty, services.allSatisfy({ $0.status == .empty }) {
            return EnvironmentStatus(level: .unknown, label: "Not deployed yet", issues: [])
        }
        // Its address was deliberately not called; the cloud's own report stands.
        if environment.publicEndpointHealth == nil, !services.isEmpty, services.allSatisfy({ $0.status == .running }) {
            return EnvironmentStatus(level: .good, label: "Running", issues: [])
        }
        if !environment.uncheckedServices.isEmpty {
            return EnvironmentStatus(level: .unknown, label: checks.isEmpty ? "Not checked" : "Partly checked", issues: [])
        }
        if !checks.isEmpty {
            return EnvironmentStatus(level: .good, label: "Live", issues: [])
        }
        guard health == .inSync else {
            return EnvironmentStatus(level: .unknown, label: environment.observation?.engine == "opentofu" ? "Drift not checked" : "Not checked", issues: [])
        }
        return EnvironmentStatus(level: .good, label: "Up to date", issues: [])
    }
}

public struct ProjectStatus: Equatable, Sendable {
    public let level: StatusLevel
    public let headline: String
    public let detail: String?
    public let issues: [StatusIssue]
    /// Where the owner's app can be opened, preferring its recorded primary environment.
    public let liveURL: URL?

    public static func evaluate(
        snapshot: ProjectSnapshot?,
        refreshError: String?,
        isInitialized: Bool,
        tests: [ProjectActivity.TestGroup]? = nil
    ) -> ProjectStatus {
        if let refreshError {
            let headline: String
            let detail: String
            if refreshError.contains("does not match the project spec schema") {
                headline = "Can’t read project settings"
                detail = "Check that this project uses a version of Hypervibe that supports these settings. Check the field names in spec.json for typos."
            } else if refreshError.contains("spec.json is not valid JSON") {
                headline = "Can’t read project settings"
                detail = "Fix the JSON syntax in .hypervibe/spec.json, then retry the check."
            } else if refreshError == HypervibeClientError.appOlderThanData.errorDescription {
                headline = "Update Hypervibe"
                detail = refreshError
            } else {
                headline = snapshot == nil ? "Couldn’t check this project" : "Couldn’t refresh the last known status"
                detail = "Check the error details below, then retry the check."
            }
            return ProjectStatus(
                level: .attention, headline: headline, detail: detail,
                issues: [StatusIssue(id: "refresh-failed", level: .attention, title: headline, chatPrompt: nil)],
                liveURL: nil
            )
        }

        guard let snapshot else {
            if !isInitialized {
                return ProjectStatus(
                    level: .unknown,
                    headline: "Ready for chat",
                    detail: "This project isn't set up yet. Restart your coding agent and ask it to set the project up with Hypervibe.",
                    issues: [],
                    liveURL: nil
                )
            }
            return ProjectStatus(
                level: .unknown,
                headline: "Not checked yet",
                detail: nil,
                issues: [],
                liveURL: nil
            )
        }

        let environments = snapshot.environments.map {
            EnvironmentStatus.evaluate($0, projectName: snapshot.projectName)
        }
        var findings = environments.flatMap(\.issues)
        if let group = tests?.first(where: { $0.summary?.needsAttention == true }) {
            findings.append(StatusIssue(id: "github-tests", level: .attention,
                title: "\(group.title) need attention", chatPrompt: nil))
        }
        // Stable sort: worst first, otherwise environment order.
        let issues = findings.enumerated()
            .sorted { ($0.element.level, $1.offset) > ($1.element.level, $0.offset) }
            .map(\.element)

        let liveURL = liveURL(in: snapshot)
        guard let worst = issues.first else {
            let headline: String
            let allVerified = !environments.isEmpty && snapshot.environments.allSatisfy { $0.observation?.verified == true }
            let allGood = allVerified && environments.allSatisfy { $0.level == .good }
            if allGood {
                headline = environments.allSatisfy { $0.label == "Live" } ? "Everything is running" : "Everything is up to date"
            } else if !environments.isEmpty,
                environments.allSatisfy({ $0.label == "Not deployed yet" }) {
                headline = "Not deployed yet"
            } else if allVerified && environments.contains(where: { $0.label == "Not deployed yet" }) {
                headline = "Not all environments are deployed yet"
            } else if environments.contains(where: { $0.level == .good }) {
                headline = "Environment checks are incomplete"
            } else {
                headline = "Not checked yet"
            }
            return ProjectStatus(
                level: allGood ? .good : .unknown,
                headline: headline,
                detail: nil,
                issues: [],
                liveURL: liveURL
            )
        }

        let sameLevel = issues.filter { $0.level == worst.level }.count
        let headline: String
        if issues.count == 1 {
            headline = worst.title
        } else if worst.level == .down {
            headline = sameLevel == 1 ? "1 service is down" : "\(sameLevel) services are down"
        } else {
            headline = "\(issues.count) things need your attention"
        }
        return ProjectStatus(
            level: worst.level,
            headline: headline,
            detail: nil,
            issues: issues,
            liveURL: liveURL
        )
    }

    public static func refreshDiagnostic(_ error: String) -> String {
        // The CLI's fallback advice can discard shared settings.
        guard let advice = error.range(of: " Fix the file (or ") else { return error }
        return String(error[..<advice.lowerBound])
    }

    private static func liveURL(in snapshot: ProjectSnapshot) -> URL? {
        let primary = snapshot.environments.filter(\.isPrimary)
        let candidates = snapshot.environments.count == 1
            ? snapshot.environments
            : (primary.isEmpty ? snapshot.environments.filter(\.isProductionTarget) : primary)
        guard candidates.count == 1 else { return nil }
        return candidates.first?.appURL
    }
}

public extension ProjectSnapshot {
    /// Always open on something useful: the primary environment, else the
    /// production that still receives its visitors, else the first by name. An explicit selection that disappeared must not
    /// silently redirect the check to another environment.
    func selectedEnvironment(_ key: String? = nil) -> EnvironmentSnapshot? {
        if let key { return environments.first { $0.releaseKey == key } }
        return orderedEnvironments.first
    }

    var orderedEnvironments: [EnvironmentSnapshot] {
        environments.sorted {
            if $0.isPrimary != $1.isPrimary { return $0.isPrimary }
            if $0.isProductionTarget != $1.isProductionTarget { return $0.isProductionTarget }
            if ($0.trafficTarget == nil) != ($1.trafficTarget == nil) { return $0.trafficTarget == nil }
            if ($0.production == nil) != ($1.production == nil) { return $0.production == nil }
            return $0.name < $1.name
        }
    }
}

public extension EnvironmentSnapshot {
    var appCheck: PublicEndpointHealth? {
        guard observation?.health != .stale, let url = appURL else { return nil }
        // A custom address may be checked through the provider's own URL.
        return publicEndpointHealth?.first { $0.ok && $0.url == url }
            ?? publicEndpointHealth?.first { check in
                check.ok && resources.contains { $0.kind == .service && $0.isPublic != false && $0.name == check.service }
            }
    }

    /// Where this environment's app can be opened, once a public address is known.
    var appURL: URL? {
        if trafficTarget != nil { return nil }
        if let publicDomain, let url = URL(string: "https://\(publicDomain)") { return url }
        for resource in resources where resource.kind == .service && resource.isPublic != false {
            if let url = publicEndpointHealth?.first(where: { $0.service == resource.name })?.url
                ?? observation?.service(named: resource.name)?.preferredURL {
                return url
            }
        }
        return nil
    }
}

public extension EnvironmentSnapshot {
    /// What people look for first comes first: the app they open, then the
    /// work behind it, then its data, then the plumbing.
    var resourcesByImportance: [ResourceSummary] {
        func rank(_ resource: ResourceSummary) -> Int {
            switch resource.kind {
            case .service:
                switch resource.workloadKind {
                case "worker": return 2
                case "cron": return 3
                // A private service still serves requests; it follows the public ones.
                default: return resource.isPublic == false ? 1 : 0
                }
            case .ios: return 4
            case .database: return 5
            case .storage: return 6
            case .queue: return 7
            case .domain: return 8
            case .ci: return 9
            }
        }
        return resources.enumerated()
            .sorted { (rank($0.element), $0.offset) < (rank($1.element), $1.offset) }
            .map(\.element)
    }
}

/// Everything Hypervibe wants to do to one resource, said once.
public struct WaitingChange: Equatable, Sendable {
    public let title: String
    public let actionType: String
    public let kind: String
    public let provider: String
    public var reasons: [String]
    public var settings: [String]
}

/// What one environment's screen says: whether the app is up first, then
/// each thing that needs the owner, each said once.
public struct EnvironmentSummary: Equatable, Sendable {
    public let level: StatusLevel
    public let headline: String
    public let issues: [StatusIssue]
    /// The headline already is the single issue, so its row needs no title.
    public let headlineStatesTheIssue: Bool
    public let appURL: URL?
    /// The changes behind the "changes waiting" issue, when Hypervibe named
    /// them: one entry per resource, with every reason it gave.
    public let changes: [WaitingChange]
    /// Waiting changes Hypervibe counted but did not name.
    public let unnamedChangeCount: Int

    public static func changesIssueID(_ environment: String) -> String {
        "\(environment)|changes"
    }

    public static func evaluate(
        _ environment: EnvironmentSnapshot,
        projectName: String
    ) -> EnvironmentSummary {
        let status = EnvironmentStatus.evaluate(environment, projectName: projectName)
        // Worst first, otherwise the order they were found in.
        let issues = status.issues.enumerated()
            .sorted { ($0.element.level, $1.offset) > ($1.element.level, $0.offset) }
            .map(\.element)
        let down = issues.filter { $0.level == .down }

        let level: StatusLevel
        let headline: String
        var headlineStatesTheIssue = false
        if !down.isEmpty {
            level = .down
            headlineStatesTheIssue = issues.count == 1
            // A lone problem is the headline; with more, each row says its own.
            headline = issues.count == 1
                ? down[0].title
                : (down.count == 1 ? "1 service is down" : "\(down.count) services are down")
        } else if environment.isResponding, status.level != .unknown,
                  environment.observation?.alerts?.isEmpty != false {
            // The app answering is the main news; anything waiting is listed under it.
            (level, headline) = (.good, "Your app is running")
        } else if issues.count == 1 {
            (level, headline, headlineStatesTheIssue) = (status.level, issues[0].title, true)
        } else if issues.count > 1 {
            (level, headline) = (status.level, "\(issues.count) things need your attention")
        } else {
            (level, headline) = (status.level, status.label)
        }

        let hasChangesIssue = issues.contains { $0.id == changesIssueID(environment.name) }
        let named = hasChangesIssue ? environment.observation?.driftedResources ?? [] : []
        var changes: [WaitingChange] = []
        for resource in named {
            let reasons = [resource.reason].compactMap { $0 }.filter { !$0.isEmpty }
            // Variables arrive as "env:NAME"; the name alone is what people know.
            let settings = (resource.fields ?? []).map {
                $0.hasPrefix("env:") ? String($0.dropFirst(4)) : $0
            }
            if let index = changes.firstIndex(where: {
                $0.title == resource.title && $0.kind == resource.kind && $0.provider == resource.provider
            }) {
                changes[index].reasons += reasons.filter { !changes[index].reasons.contains($0) }
                changes[index].settings += settings.filter { !changes[index].settings.contains($0) }
            } else {
                changes.append(WaitingChange(
                    title: resource.title, actionType: resource.actionType, kind: resource.kind,
                    provider: resource.provider, reasons: reasons, settings: settings
                ))
            }
        }
        let counted = hasChangesIssue ? max(environment.observation?.driftCount ?? 0, 1) : 0
        return EnvironmentSummary(
            level: level,
            headline: headline,
            issues: issues,
            headlineStatesTheIssue: headlineStatesTheIssue,
            appURL: environment.appURL,
            changes: changes,
            unnamedChangeCount: max(counted - named.count, 0)
        )
    }
}

/// A change worth interrupting the owner for. Text contains names only.
public struct StatusNotice: Equatable, Identifiable, Sendable {
    public let id: String
    public let title: String
    public let body: String

    public init(id: String, title: String, body: String) {
        self.id = id
        self.title = title
        self.body = body
    }
}

public enum StatusChanges {
    /// Public addresses that stopped or resumed responding between two checks.
    /// A first check has nothing to compare against and reports nothing.
    public static func notices(
        previous: ProjectSnapshot?,
        current: ProjectSnapshot
    ) -> [StatusNotice] {
        guard let previous, previous.projectID == current.projectID else { return [] }
        var notices: [StatusNotice] = []
        for environment in current.environments {
            guard let checks = environment.publicEndpointHealth,
                let earlier = previous.responses(for: environment.releaseKey) else { continue }
            for check in checks {
                guard let before = earlier[check.service], before != check.ok else {
                    continue
                }
                let id = "\(current.projectID.uuidString)|\(environment.name)|\(check.service)"
                notices.append(
                    check.ok
                        ? StatusNotice(
                            id: id,
                            title: "\(current.projectName) is back up",
                            body: "\(check.service) in \(environment.name) is responding again."
                        )
                        : StatusNotice(
                            id: id,
                            title: "\(current.projectName) is down",
                            body: "\(check.service) in \(environment.name) stopped responding."
                        )
                )
            }
        }
        return notices
    }
}
