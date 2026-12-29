import Foundation

public enum EnvironmentHealth: String, Codable, Equatable, Sendable {
    case inSync
    case drifted
    case blocked
    case unverified
    case failed
    case stale
    case unknown
}

public enum ResourceKind: String, Codable, Equatable, Sendable {
    case service
    case database
    case storage
    case domain
    case queue
    case ci
    case ios
}

public enum RelationshipKind: String, Codable, Equatable, Sendable {
    case uses
    case injectsInto
    case dependsOn
}

public struct ResourceRelationship: Codable, Equatable, Sendable {
    public let kind: RelationshipKind
    public let targetResourceID: String

    public init(kind: RelationshipKind, targetResourceID: String) {
        self.kind = kind
        self.targetResourceID = targetResourceID
    }
}

public struct ResourceSummary: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let kind: ResourceKind
    public let name: String
    public let desiredProvider: String
    public let observedProvider: String?
    public let relationships: [ResourceRelationship]
    public let workloadKind: String?
    public let isPublic: Bool?
    public let healthCheckPath: String?
    public let boundURL: URL?

    public init(
        id: String,
        kind: ResourceKind,
        name: String,
        desiredProvider: String,
        observedProvider: String? = nil,
        relationships: [ResourceRelationship] = [],
        workloadKind: String? = nil,
        isPublic: Bool? = nil,
        healthCheckPath: String? = nil,
        boundURL: URL? = nil
    ) {
        self.id = id
        self.kind = kind
        self.name = name
        self.desiredProvider = desiredProvider
        self.observedProvider = observedProvider
        self.relationships = relationships
        self.workloadKind = workloadKind
        self.isPublic = isPublic
        self.healthCheckPath = healthCheckPath
        self.boundURL = boundURL
    }
}

public struct PublicEndpointHealth: Codable, Equatable, Identifiable, Sendable {
    public var id: String { service }

    public let service: String
    public let url: URL
    public let ok: Bool
    public let status: Int?
    public let latencyMs: Int
    public let checkedAt: Date

    public init(
        service: String,
        url: URL,
        ok: Bool,
        status: Int?,
        latencyMs: Int,
        checkedAt: Date
    ) {
        self.service = service
        self.url = url
        self.ok = ok
        self.status = status
        self.latencyMs = latencyMs
        self.checkedAt = checkedAt
    }
}

public enum ServiceLiveStatus: String, Codable, Equatable, Sendable {
    case running
    case failed
    case empty
    case unknown
}

public struct ServiceObservation: Codable, Equatable, Sendable {
    public let name: String
    public let status: ServiceLiveStatus
    public let url: URL?
    public let customDomains: [String]

    public init(
        name: String,
        status: ServiceLiveStatus,
        url: URL?,
        customDomains: [String]
    ) {
        self.name = name
        self.status = status
        self.url = url
        self.customDomains = customDomains
    }

    /// Custom domain when one is attached, otherwise the provider URL.
    public var preferredURL: URL? {
        PublicServiceEndpoint.preferredURL(
            customDomains: customDomains,
            fallbackURL: url
        )
    }
}

public struct DriftedResource: Codable, Equatable, Sendable {
    public let kind: String
    public let name: String
    public let actionType: String
    public let provider: String
    // Optional so snapshots cached by older companion builds still decode.
    /// Why Hypervibe wants this change, in its own words.
    public let reason: String?
    /// Names of the settings that differ. Their values are never kept.
    public let fields: [String]?

    public init(
        kind: String,
        name: String,
        actionType: String,
        provider: String,
        reason: String? = nil,
        fields: [String]? = nil
    ) {
        self.kind = kind
        self.name = name
        self.actionType = actionType
        self.provider = provider
        self.reason = reason
        self.fields = fields
    }

    /// "Update documents", in everyday words.
    public var title: String {
        let verb: String
        switch actionType {
        case "create": verb = "Add"
        case "update": verb = "Update"
        case "replace": verb = "Replace"
        case "destroy": verb = "Remove"
        default: verb = "Change"
        }
        return "\(verb) \(name)"
    }
}

/// Configured replicas and wake-up observations are not application health.
public struct WorkerObservation: Codable, Equatable, Identifiable, Sendable {
    public var id: String { service }
    public let service: String
    public let mode: String
    public let instances: Int?
    public let wakerState: String?
    public let lastWakeAt: Date?
    public let pendingWork: Int?
    public let pendingWorkReadFailed: Bool
    public var activity: String? = nil
    public var running: Int? = nil

    public var needsAttention: Bool { wakeUpCheckFailed || workloadFailed }
    /// The wake-up check itself failed. Only on-demand workers have one.
    public var wakeUpCheckFailed: Bool { pendingWorkReadFailed || wakerState == "FAILED" }
    public var workloadFailed: Bool { activity == "failed" }

    public var configurationSummary: String {
        let modeLabel: String
        switch mode {
        case "on-demand": modeLabel = "On demand"
        case "always-on": modeLabel = "Always on"
        case "pause-requested": modeLabel = "Pause requested"
        default: modeLabel = "Unknown mode"
        }
        let replicas = instances.map { "\($0) configured \($0 == 1 ? "instance" : "instances")" } ?? "Instance count not observed"
        return "\(modeLabel) · \(replicas)"
    }

    public var activitySummary: String? {
        if let activity {
            switch activity {
            case "idle": return "Idle · scaled to zero"
            case "running": return running.map { "\($0) running" } ?? "Running"
            case "starting": return "Starting"
            case "failed": return "Workload failed"
            default: return "Current activity unknown"
            }
        }
        if pendingWorkReadFailed { return "Wake-up check cannot read pending work" }
        if wakerState == "FAILED" { return "Wake-up check failed" }
        if let pendingWork { return "\(pendingWork) pending \(pendingWork == 1 ? "task" : "tasks")" }
        return wakerState.map { "Wake-up check: \($0.lowercased())" }
    }
}

public struct ObservationSummary: Codable, Equatable, Sendable {
    public let health: EnvironmentHealth
    public let verified: Bool
    public let driftCount: Int
    public let unmanagedCount: Int
    public let blockedProviders: [String]
    public let latestAttemptAt: Date
    public let latestSuccessfulAt: Date?
    // Optional so snapshots cached by older companion builds still decode.
    public let services: [ServiceObservation]?
    public let driftedResources: [DriftedResource]?
    public let engine: String?
    /// nil means workers were not read; an empty array means none configured.
    public let workers: [WorkerObservation]?
    /// Facts from an incomplete status answer (databases, backups). They are shown
    /// as returned and never make the environment healthy.
    public let partialEvidence: [String]?
    public let alerts: [String]?

    public var infrastructureStatus: String? {
        engine == "opentofu"
            ? "Drift not observed here. Ask chat to run hv_plan scope=\"infrastructure\"."
            : nil
    }

    public init(
        health: EnvironmentHealth,
        verified: Bool,
        driftCount: Int,
        unmanagedCount: Int,
        blockedProviders: [String],
        latestAttemptAt: Date,
        latestSuccessfulAt: Date?,
        services: [ServiceObservation]? = nil,
        driftedResources: [DriftedResource]? = nil,
        engine: String? = nil,
        workers: [WorkerObservation]? = nil,
        partialEvidence: [String]? = nil,
        alerts: [String]? = nil
    ) {
        self.health = health
        self.verified = verified
        self.driftCount = driftCount
        self.unmanagedCount = unmanagedCount
        self.blockedProviders = blockedProviders
        self.latestAttemptAt = latestAttemptAt
        self.latestSuccessfulAt = latestSuccessfulAt
        self.services = services
        self.driftedResources = driftedResources
        self.engine = engine
        self.workers = workers
        self.partialEvidence = partialEvidence
        self.alerts = alerts
    }

    public func service(named name: String) -> ServiceObservation? {
        services?.first { $0.name == name }
    }

    public func driftedResource(matching resource: ResourceSummary) -> DriftedResource? {
        guard let driftedResources else { return nil }
        if let exactMatch = driftedResources.first(where: {
            $0.kind == resource.kind.rawValue && $0.name == resource.name
        }) {
            return exactMatch
        }

        // These desired-state rows are singletons, while hv_status actions use
        // provider-specific names such as the database engine or CI workflow.
        switch resource.kind {
        case .database, .ci, .ios:
            return driftedResources.first { $0.kind == resource.kind.rawValue }
        default:
            return nil
        }
    }
}

public enum AggregateHealth {
    public static func needsAttention(
        snapshots: [ProjectSnapshot],
        hasRefreshFailure: Bool,
        activity: [UUID: ProjectActivity] = [:]
    ) -> Bool {
        if hasRefreshFailure { return true }
        return snapshots.contains {
            ProjectStatus.evaluate(
                snapshot: $0,
                refreshError: nil,
                isInitialized: true,
                tests: activity[$0.projectID]?.tests
            ).level >= .attention
        }
    }
}

public struct EnvironmentSnapshot: Codable, Equatable, Identifiable, Sendable {
    public var id: String { name }

    public let name: String
    public let environmentKey: String?
    public var releaseKey: String { environmentKey ?? name }
    /// Older caches and unmarked specs have no recorded live role.
    public let production: Bool?
    public let isPrimary: Bool
    public let specRevision: Int
    public let resources: [ResourceSummary]
    public let deployment: DeploymentConfiguration?
    /// False when the deployment settings were never read from the spec, as in a
    /// snapshot cached by an older build. Unknown is not "no settings": it must
    /// never be treated as a direct deploy.
    public let deploymentKnown: Bool
    public let observation: ObservationSummary?
    public let publicEndpointHealth: [PublicEndpointHealth]?
    /// The custom address visitors use for this environment, including one
    /// another environment has handed over to it.
    public let publicDomain: String?
    /// Set while this environment is paused and its address serves another one.
    public let trafficTarget: String?

    public init(
        name: String,
        environmentKey: String? = nil,
        specRevision: Int,
        resources: [ResourceSummary],
        production: Bool? = nil,
        isPrimary: Bool = false,
        deployment: DeploymentConfiguration? = nil,
        deploymentKnown: Bool = true,
        observation: ObservationSummary?,
        publicEndpointHealth: [PublicEndpointHealth]? = nil,
        publicDomain: String? = nil,
        trafficTarget: String? = nil
    ) {
        self.name = name
        self.environmentKey = environmentKey
        self.production = production
        self.isPrimary = isPrimary
        self.specRevision = specRevision
        self.resources = resources
        self.deployment = deployment
        self.deploymentKnown = deploymentKnown
        self.observation = observation
        self.publicEndpointHealth = publicEndpointHealth
        self.publicDomain = publicDomain
        self.trafficTarget = trafficTarget
    }

    private enum CodingKeys: String, CodingKey {
        case name, environmentKey, production, isPrimary, specRevision, resources, deployment, deploymentKnown, observation, publicEndpointHealth
        case publicDomain, trafficTarget
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        name = try container.decode(String.self, forKey: .name)
        environmentKey = try container.decodeIfPresent(String.self, forKey: .environmentKey)
        production = try container.decodeIfPresent(Bool.self, forKey: .production)
        isPrimary = try container.decodeIfPresent(Bool.self, forKey: .isPrimary) ?? false
        specRevision = try container.decode(Int.self, forKey: .specRevision)
        resources = try container.decode([ResourceSummary].self, forKey: .resources)
        deployment = try container.decodeIfPresent(DeploymentConfiguration.self, forKey: .deployment)
        deploymentKnown = try container.decodeIfPresent(Bool.self, forKey: .deploymentKnown) ?? (deployment != nil)
        observation = try container.decodeIfPresent(ObservationSummary.self, forKey: .observation)
        publicEndpointHealth = try container.decodeIfPresent([PublicEndpointHealth].self, forKey: .publicEndpointHealth)
        publicDomain = try container.decodeIfPresent(String.self, forKey: .publicDomain)
        trafficTarget = try container.decodeIfPresent(String.self, forKey: .trafficTarget)
    }

    public var isProductionTarget: Bool {
        production == true
    }

    public var uncheckedServices: [String] {
        resources.filter { resource in
            resource.kind == .service && resource.isPublic == true &&
                publicEndpointHealth?.contains(where: { $0.service == resource.name }) != true
        }.map(\.name)
    }

    public var isResponding: Bool {
        guard let checks = publicEndpointHealth, !checks.isEmpty, uncheckedServices.isEmpty else { return false }
        return checks.allSatisfy(\.ok)
    }
}

public enum RecentRunStatus: String, Codable, Equatable, Sendable {
    case pending
    case running
    case succeeded
    case failed
    case blocked
    case cancelled
    case unknown
}

public enum ConnectionStatus: String, Equatable, Sendable {
    case pending
    case verified
    case failed
    case unknown
}

public struct ConnectionSummary: Equatable, Identifiable, Sendable {
    public var id: String { "\(provider)|\(scope)" }

    public let provider: String
    public let scope: String
    public let status: ConnectionStatus
    public let lastVerifiedAt: Date?

    public init(
        provider: String,
        scope: String,
        status: ConnectionStatus,
        lastVerifiedAt: Date?
    ) {
        self.provider = provider
        self.scope = scope
        self.status = status
        self.lastVerifiedAt = lastVerifiedAt
    }
}

/// One account this project needs access to, and whether this Mac has it.
/// Hypervibe works this out from the project's own setup.
public struct ConnectionNeed: Equatable, Identifiable, Sendable {
    public enum Status: String, Equatable, Sendable {
        case verified
        /// A credential is saved but has not been confirmed to work.
        case unverified
        case missing
        /// The integration was moved to an opt-in plugin that is not installed yet.
        case pluginMissing = "plugin_missing"
    }

    public var id: String { "\(provider)|\(scope ?? "")|\(purposes.joined(separator: ","))" }

    public let provider: String
    public let scope: String?
    public let status: Status
    /// What the project uses it for, such as "hosting" or "domain DNS".
    public let purposes: [String]
    public let environments: [String]
    /// Actionable install or setup instruction supplied by Hypervibe core (for example plugin install command).
    public let guidance: String?

    public init(
        provider: String,
        scope: String? = nil,
        status: Status,
        purposes: [String] = [],
        environments: [String] = [],
        guidance: String? = nil
    ) {
        self.provider = provider
        self.scope = scope
        self.status = status
        self.purposes = purposes
        self.environments = environments
        self.guidance = guidance
    }

    public func applies(to environment: EnvironmentSnapshot) -> Bool {
        environments.isEmpty || environments.contains(environment.name)
    }

    public static func combinedStatus(_ needs: [ConnectionNeed]) -> Status? {
        if needs.contains(where: { $0.status == .missing }) { return .missing }
        if needs.contains(where: { $0.status == .pluginMissing }) { return .pluginMissing }
        if needs.contains(where: { $0.status == .unverified }) { return .unverified }
        return needs.first?.status
    }

    /// Whether a saved connection plausibly serves this need. Used only to
    /// sort the saved list; Hypervibe decides what is actually used.
    public func mayUse(_ connection: ConnectionSummary) -> Bool {
        guard connection.provider.caseInsensitiveCompare(provider) == .orderedSame else { return false }
        guard let scope = scope?.lowercased(), connection.scope != "global" else { return true }
        let saved = connection.scope.lowercased()
        // A domain's access is often saved under its parent zone.
        return saved == scope || scope.hasSuffix("." + saved)
    }
}

public struct CompanionRefresh: Equatable, Sendable {
    public let snapshot: ProjectSnapshot
    public let connections: [ConnectionNeed]
    public let connectionsChecked: Bool
    public let activity: ProjectActivity
    /// Nil when the sign-ins could not be read; the panel then shows this Mac's own logins.
    public var signIns: ProjectSignIns? = nil
}

public struct RecentRunSummary: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let environment: String?
    public let type: String
    public let status: RecentRunStatus
    public let startedAt: Date?
    public let completedAt: Date?

    public init(
        id: String,
        environment: String?,
        type: String,
        status: RecentRunStatus,
        startedAt: Date?,
        completedAt: Date?
    ) {
        self.id = id
        self.environment = environment
        self.type = type
        self.status = status
        self.startedAt = startedAt
        self.completedAt = completedAt
    }
}

public struct ProjectSnapshot: Codable, Equatable, Sendable {
    public static let schemaVersion = 1

    public let projectID: UUID
    public let projectName: String
    public let generatedAt: Date
    public let environments: [EnvironmentSnapshot]
    public let recentRuns: [RecentRunSummary]
    public let github: GitHubInfrastructureSummary?

    public init(
        projectID: UUID,
        projectName: String,
        generatedAt: Date,
        environments: [EnvironmentSnapshot],
        recentRuns: [RecentRunSummary],
        github: GitHubInfrastructureSummary? = nil
    ) {
        self.projectID = projectID
        self.projectName = projectName
        self.generatedAt = generatedAt
        self.environments = environments
        self.recentRuns = recentRuns
        self.github = github
    }

    // Keep only the last up/down comparison for unselected environments.
    // Never surface these results as a current observation or response time.
    private var notificationBaseline: [String: [String: Bool]]?

    func responses(for key: String) -> [String: Bool]? {
        guard let checks = selectedEnvironment(key)?.publicEndpointHealth else {
            return notificationBaseline?[key]
        }
        return Dictionary(checks.map { ($0.service, $0.ok) }, uniquingKeysWith: { _, latest in latest })
    }

    mutating func preserveNotificationBaseline(from previous: ProjectSnapshot?) {
        guard let previous, projectID == previous.projectID else { return }
        var baseline: [String: [String: Bool]] = [:]
        for environment in environments where environment.publicEndpointHealth == nil {
            baseline[environment.releaseKey] = previous.responses(for: environment.releaseKey)
        }
        notificationBaseline = baseline.isEmpty ? nil : baseline
    }

    public func markingObservationsStale() -> ProjectSnapshot {
        var stale = ProjectSnapshot(
            projectID: projectID,
            projectName: projectName,
            generatedAt: generatedAt,
            environments: environments.map { environment in
                guard let observation = environment.observation else {
                    return environment
                }
                return EnvironmentSnapshot(
                    name: environment.name,
                    environmentKey: environment.environmentKey,
                    specRevision: environment.specRevision,
                    resources: environment.resources,
                    production: environment.production,
                    isPrimary: environment.isPrimary,
                    deployment: environment.deployment,
                    deploymentKnown: environment.deploymentKnown,
                    observation: ObservationSummary(
                        health: .stale,
                        verified: observation.verified,
                        driftCount: observation.driftCount,
                        unmanagedCount: observation.unmanagedCount,
                        blockedProviders: observation.blockedProviders,
                        latestAttemptAt: observation.latestAttemptAt,
                        latestSuccessfulAt: observation.latestSuccessfulAt,
                        services: observation.services,
                        driftedResources: observation.driftedResources,
                        engine: observation.engine,
                        workers: observation.workers
                    ),
                    publicEndpointHealth: environment.publicEndpointHealth,
                    publicDomain: environment.publicDomain,
                    trafficTarget: environment.trafficTarget
                )
            },
            recentRuns: recentRuns,
            github: github
        )
        stale.notificationBaseline = notificationBaseline
        return stale
    }
}

public struct GitHubAutomationSummary: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let kind: String
    public let enabled: Bool
    public let cron: String?
    public let timezone: String?
    public let requiresOpenAI: Bool

    public init(
        id: String,
        kind: String,
        enabled: Bool,
        cron: String?,
        timezone: String?,
        requiresOpenAI: Bool
    ) {
        self.id = id
        self.kind = kind
        self.enabled = enabled
        self.cron = cron
        self.timezone = timezone
        self.requiresOpenAI = requiresOpenAI
    }
}

public struct GitHubInfrastructureSummary: Codable, Equatable, Sendable {
    public let repository: String?
    public let canonicalEnvironment: String?
    public let automations: [GitHubAutomationSummary]
    public let dependencyFeatures: [String]
    public let securityFeatures: [String]

    public init(
        repository: String?,
        canonicalEnvironment: String?,
        automations: [GitHubAutomationSummary],
        dependencyFeatures: [String],
        securityFeatures: [String]
    ) {
        self.repository = repository
        self.canonicalEnvironment = canonicalEnvironment
        self.automations = automations
        self.dependencyFeatures = dependencyFeatures
        self.securityFeatures = securityFeatures
    }
}
