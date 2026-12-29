import Foundation

enum HypervibeResponseMapper {
    struct Topology: Equatable, Sendable {
        let projectName: String
        let specRevision: Int
        let environments: [EnvironmentSnapshot]
        let github: GitHubInfrastructureSummary?
        let hasGitHub: Bool
    }

    struct CIDefinitionCatalog: Equatable, Sendable {
        let definitions: [CIDefinitionSummary]
        let usesCanonicalBindings: Bool
    }

    static func decodeTopology(_ data: Data) throws -> Topology {
        let envelope: ToolEnvelope<SpecToolData> = try decodeEnvelope(data)
        guard let payload = envelope.data else {
            throw HypervibeClientError.malformedResponse("hv_spec returned no data.")
        }

        let environments = payload.spec.environments
            .map { name, environment in
                EnvironmentSnapshot(
                    name: name,
                    environmentKey: payload.environmentKeys?[name],
                    specRevision: payload.revision,
                    resources: resources(for: environment),
                    production: environment.production,
                    isPrimary: payload.spec.primaryEnvironment == name,
                    deployment: environment.deploy.map {
                        DeploymentConfiguration(
                            strategy: $0.strategy,
                            trigger: $0.trigger,
                            branch: $0.branch,
                            autoDeploy: $0.autoDeploy,
                            promoteFrom: $0.promoteFrom
                        )
                    },
                    observation: nil,
                    publicDomain: environment.domainTarget == nil
                        ? environment.domain ?? payload.spec.environments.values
                            .first { $0.domainTarget?.environment == name }?.domain
                        : nil,
                    trafficTarget: environment.domainTarget?.environment
                )
            }
            .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }

        return Topology(
            projectName: payload.project.name,
            specRevision: payload.revision,
            environments: environments,
            github: githubSummary(payload.spec.github),
            hasGitHub: payload.spec.github?.repository != nil
                || payload.project.gitRemoteUrl?.range(of: #"^(?:https?://|ssh://)?(?:git@)?github\.com[:/]"#, options: [.regularExpression, .caseInsensitive]) != nil
        )
    }

    private static func githubSummary(
        _ github: DesiredProjectSpec.GitHub?
    ) -> GitHubInfrastructureSummary? {
        guard let github, github.enabled else { return nil }
        let automations: [GitHubAutomationSummary] = github.actions.map { id, automation in
            let schedule = automation.schedule ?? automation.triggers?.schedule
            return GitHubAutomationSummary(
                id: id,
                kind: automation.kind,
                enabled: automation.enabled,
                cron: schedule?.cron,
                timezone: schedule?.timezone,
                requiresOpenAI: automation.kind != "check"
            )
        }.sorted { $0.id.localizedCaseInsensitiveCompare($1.id) == .orderedAscending }
        var dependencyFeatures: [String] = []
        if github.dependencies.alerts { dependencyFeatures.append("Alerts") }
        if github.dependencies.securityUpdates { dependencyFeatures.append("Security updates") }
        if !github.dependencies.versionUpdates.isEmpty { dependencyFeatures.append("Version updates") }
        var securityFeatures: [String] = []
        if github.security.codeScanning { securityFeatures.append("Code scanning") }
        if github.security.secretScanning { securityFeatures.append("Secret scanning") }
        if github.security.pushProtection { securityFeatures.append("Push protection") }
        return GitHubInfrastructureSummary(
            repository: github.repository,
            canonicalEnvironment: github.canonicalEnvironment,
            automations: automations,
            dependencyFeatures: dependencyFeatures,
            securityFeatures: securityFeatures
        )
    }

    static func decodeObservation(
        _ data: Data,
        attemptedAt: Date,
        previous: ObservationSummary?
    ) throws -> ObservationSummary {
        let envelope = try JSONDecoder().decode(ToolEnvelope<StatusToolData>.self, from: data)
        if !envelope.ok {
            // Alarms and billing can still be read when the workload reader fails.
            struct Failure: Decodable {
                struct Detail: Decodable { let details: CloudChecks? }
                let error: Detail?
            }
            let checks = try JSONDecoder().decode(Failure.self, from: data).error?.details
            guard let checks, !checks.alerts.isEmpty else {
                throw HypervibeClientError.tool(code: envelope.error?.code ?? "UNKNOWN",
                    message: envelope.error?.message ?? "Could not check this environment.", hint: envelope.hint)
            }
            return failedObservation(attemptedAt: attemptedAt, previous: previous, alerts: checks.alerts)
        }
        guard let payload = envelope.data else {
            throw HypervibeClientError.malformedResponse("hv_status returned no data.")
        }

        if payload.engine == "opentofu" {
            return ObservationSummary(
                health: .unverified, verified: false, driftCount: 0, unmanagedCount: 0,
                blockedProviders: [], latestAttemptAt: attemptedAt, latestSuccessfulAt: nil,
                engine: payload.engine,
                workers: payload.workers?.map { worker in
                    WorkerObservation(
                        service: worker.service, mode: worker.mode, instances: worker.instances,
                        wakerState: worker.waker?.state,
                        lastWakeAt: parseDate(worker.waker?.lastRunAt),
                        pendingWork: worker.waker?.pendingWork,
                        pendingWorkReadFailed: worker.waker?.readError != nil,
                        activity: worker.activity, running: worker.running
                    )
                },
                partialEvidence: payload.partialEvidence, alerts: payload.checks.alerts
            )
        }

        let blockedProviders = Array(Set(payload.blocked.map(\.provider))).sorted()
        let isBlocked = !blockedProviders.isEmpty || payload.inputRequired.count > 0
        let health: EnvironmentHealth
        if isBlocked {
            health = .blocked
        } else if !payload.verified {
            health = .unverified
        } else if payload.inSync {
            health = .inSync
        } else {
            health = .drifted
        }

        return ObservationSummary(
            health: health,
            verified: payload.verified,
            driftCount: payload.drift.count,
            unmanagedCount: payload.unmanaged.count,
            blockedProviders: blockedProviders,
            latestAttemptAt: attemptedAt,
            latestSuccessfulAt: payload.verified
                ? parseDate(payload.observedAt) ?? attemptedAt
                : previous?.latestSuccessfulAt,
            services: payload.services?.map { service in
                ServiceObservation(
                    name: service.name,
                    status: ServiceLiveStatus(rawValue: service.status) ?? .unknown,
                    url: PublicServiceEndpoint.originURL(from: service.url),
                    customDomains: PublicServiceEndpoint.hostnames(
                        from: service.customDomains ?? []
                    )
                )
            },
            driftedResources: payload.drift.compactMap { action in
                action.resource.map { resource in
                    DriftedResource(
                        kind: resource.kind,
                        name: resource.name,
                        actionType: action.type ?? "change",
                        provider: resource.provider,
                        reason: action.reason,
                        fields: action.diff?.map(\.field)
                    )
                }
            },
            partialEvidence: payload.partialEvidence, alerts: payload.checks.alerts
        )
    }

    static func failedObservation(
        attemptedAt: Date,
        previous: ObservationSummary?,
        alerts: [String]? = nil
    ) -> ObservationSummary {
        ObservationSummary(
            health: .failed,
            verified: false,
            driftCount: previous?.driftCount ?? 0,
            unmanagedCount: previous?.unmanagedCount ?? 0,
            blockedProviders: previous?.blockedProviders ?? [],
            latestAttemptAt: attemptedAt,
            latestSuccessfulAt: previous?.latestSuccessfulAt,
            driftedResources: previous?.driftedResources,
            engine: previous?.engine,
            workers: previous?.workers,
            alerts: alerts
        )
    }

    static func decodePublicEndpointHealth(
        _ data: Data,
        fallbackService: String,
        checkedAt: Date
    ) throws -> PublicEndpointHealth {
        let envelope: ToolEnvelope<HealthToolData> = try decodeEnvelope(data)
        guard let payload = envelope.data,
            payload.service == nil || payload.service == fallbackService,
            let url = PublicServiceEndpoint.originURL(from: payload.check.url) else {
            throw HypervibeClientError.malformedResponse(
                "hv_health returned no safe endpoint result."
            )
        }
        return PublicEndpointHealth(
            service: payload.service ?? fallbackService,
            url: url,
            ok: payload.check.ok,
            status: payload.check.status,
            latencyMs: payload.check.latencyMs,
            checkedAt: checkedAt
        )
    }

    static func decodeRuns(_ data: Data) throws -> [RecentRunSummary] {
        let envelope: ToolEnvelope<RunsToolData> = try decodeEnvelope(data)
        guard let payload = envelope.data else {
            throw HypervibeClientError.malformedResponse("hv_runs returned no data.")
        }

        return payload.runs.filter { $0.historicalEnvironment != true }.map { run in
            RecentRunSummary(
                id: run.id,
                environment: run.environment,
                type: run.type,
                status: RecentRunStatus(rawValue: run.status) ?? .unknown,
                startedAt: parseDate(run.startedAt),
                completedAt: parseDate(run.completedAt)
            )
        }
    }

    static func decodeCIDefinitionCatalog(_ data: Data) throws -> CIDefinitionCatalog {
        let envelope: ToolEnvelope<CIStatusToolData> = try decodeEnvelope(data)
        guard let payload = envelope.data else {
            throw HypervibeClientError.malformedResponse("hv_ci_status returned no data.")
        }
        return CIDefinitionCatalog(
            definitions: payload.definitions.map {
                CIDefinitionSummary(
                    id: $0.id,
                    name: $0.name,
                    path: $0.path,
                    state: $0.state
                )
            },
            usesCanonicalBindings: payload.ciProvider != nil
        )
    }

    static func decodeDirectDeployment(_ data: Data) throws -> ProductionDeploymentResult {
        let envelope: ToolEnvelope<DirectDeploymentToolData> = try decodeEnvelope(data)
        guard let payload = envelope.data else {
            throw HypervibeClientError.malformedResponse("hv_deploy returned no data.")
        }
        return ProductionDeploymentResult(
            status: payload.status,
            message: payload.message ?? "Production deployment \(payload.status).",
            runID: payload.runId,
            planID: payload.planId,
            applyRunID: payload.applyRunId,
            webURL: payload.primaryUrl.flatMap(URL.init(string:))
        )
    }

    static func decodeCIDeployment(_ data: Data) throws -> ProductionDeploymentResult {
        let envelope: ToolEnvelope<CIDeploymentToolData> = try decodeEnvelope(data)
        guard let payload = envelope.data else {
            throw HypervibeClientError.malformedResponse("hv_ci_trigger returned no data.")
        }
        return ProductionDeploymentResult(
            status: payload.run?.phase ?? "pending",
            message: "Production deployment was dispatched. Verify the CI run, then check production health.",
            runID: payload.run?.id,
            webURL: payload.run?.webUrl.flatMap(URL.init(string:))
        )
    }

    static func decodeCloudAccounts(_ data: Data) throws -> CloudAccounts {
        let envelope: ToolEnvelope<CloudAccounts> = try decodeEnvelope(data)
        guard let accounts = envelope.data else {
            throw HypervibeClientError.malformedResponse("Hypervibe returned no cloud accounts.")
        }
        return accounts
    }

    /// False while the person still has the sign-in page open.
    static func decodeSignInFinished(_ data: Data) throws -> Bool {
        struct Step: Decodable { let status: String }
        let envelope: ToolEnvelope<Step> = try decodeEnvelope(data)
        return envelope.data?.status != "waiting"
    }

    static func decodeProjectSignIns(_ data: Data) throws -> ProjectSignIns {
        let envelope: ToolEnvelope<ProjectSignIns> = try decodeEnvelope(data)
        guard let signIns = envelope.data else {
            throw HypervibeClientError.malformedResponse("Hypervibe returned no project sign-ins.")
        }
        return signIns
    }

    static func decodeConnections(_ data: Data) throws -> [ConnectionSummary] {
        try decodeConnectionCatalog(data).connections
    }

    /// The answer to hv_connections view="requirements": what this project
    /// needs, not everything saved on the Mac.
    static func decodeConnectionNeeds(_ data: Data) throws -> [ConnectionNeed] {
        let envelope: ToolEnvelope<ConnectionNeedsToolData> = try decodeEnvelope(data)
        guard let payload = envelope.data else {
            throw HypervibeClientError.malformedResponse("hv_connections returned no data.")
        }
        return payload.connections.map { need in
            ConnectionNeed(
                provider: need.provider,
                scope: need.scope,
                // Anything not confirmed is shown as needing a look, never as fine.
                status: ConnectionNeed.Status(rawValue: need.status) ?? .unverified,
                purposes: need.reasons ?? [],
                environments: need.environments ?? [],
                guidance: need.guidance
            )
        }
    }

    /// Nil when the answer carries no usage section.
    static func decodeActivity(_ data: Data, environments: Set<String>) throws -> ProjectActivity {
        struct Answer: Decodable {
            struct Activity: Decodable {
                struct Merge: Decodable { let number: Int; let actor: String?; let at: String }
                struct Release: Decodable {
                    let id: Int
                    let environment: String
                    let status: RecentRunStatus
                    let at: String
                    let pullRequest: Int?
                }
                let repository: String
                let merges: [Merge]?
                let releases: [Release]?
                struct Tests: Decodable {
                    struct Run: Decodable {
                        enum Trigger: String, Decodable { case push, schedule }
                        let id: Int
                        let event: Trigger
                        let workflow: String
                        let status: RecentRunStatus
                        let current: Bool
                        struct Failure: Decodable { let id: Int; let at: String }
                        let previousFailure: Failure?
                        let at: String
                    }
                    let branch: String
                    let runs: [Run]
                }
                let tests: Tests?
            }
            let activity: Activity
        }
        let envelope: ToolEnvelope<Answer> = try decodeEnvelope(data)
        guard let activity = envelope.data?.activity,
              activity.repository.range(of: #"^[A-Za-z0-9_-]+/[A-Za-z0-9_][A-Za-z0-9_.-]*$"#, options: .regularExpression) != nil,
              let repository = URL(string: "https://github.com/\(activity.repository)") else {
            throw HypervibeClientError.malformedResponse("Missing GitHub repository for recent activity.")
        }
        var result = ProjectActivity()
        if let tests = activity.tests {
            result.tests = try [Answer.Activity.Tests.Run.Trigger.push, .schedule].compactMap { trigger in
                let runs = try tests.runs.filter { $0.event == trigger }.map { run -> ProjectActivity.TestRun in
                    guard let date = parseDate(run.at) else { throw HypervibeClientError.malformedResponse("Invalid test time.") }
                    let previous = try run.previousFailure.map { failure -> ProjectActivity.TestRun.Failure in
                        guard let at = parseDate(failure.at) else { throw HypervibeClientError.malformedResponse("Invalid test failure time.") }
                        return .init(url: repository.appendingPathComponent("actions/runs/\(failure.id)"), date: at)
                    }
                    return .init(id: run.id, workflow: run.workflow,
                        url: repository.appendingPathComponent("actions/runs/\(run.id)"),
                        date: date, status: run.status, current: trigger == .schedule || run.current,
                        previousFailure: previous)
                }
                guard !runs.isEmpty else { return nil }
                return .init(title: trigger == .push ? "Tests on \(tests.branch)" : "Scheduled tests", runs: runs)
            }
        }
        if activity.merges == nil { result.unavailable.append("Pull requests") }
        if activity.releases == nil { result.unavailable.append("Release runs") }
        for merge in activity.merges ?? [] {
            guard let date = parseDate(merge.at) else { throw HypervibeClientError.malformedResponse("Invalid merge time.") }
            result.events.append(.init(id: "pr-\(merge.number)", date: date,
                title: "PR #\(merge.number) merged" + (merge.actor.map { " by \($0)" } ?? ""),
                url: repository.appendingPathComponent("pull/\(merge.number)"), status: nil))
        }
        for run in activity.releases ?? [] where environments.contains(run.environment) {
            guard let date = parseDate(run.at) else { throw HypervibeClientError.malformedResponse("Invalid release time.") }
            result.events.append(.init(id: "run-\(run.id)", date: date,
                title: "\(run.environment) release \(run.status.rawValue)" + (run.pullRequest.map { " · PR #\($0)" } ?? ""),
                url: repository.appendingPathComponent("actions/runs/\(run.id)"), status: run.status))
        }
        return result
    }

    static func decodeActionsUsage(_ data: Data) throws -> ActionsUsage? {
        let envelope: ToolEnvelope<ActionsUsageToolData> = try decodeEnvelope(data)
        guard let usage = envelope.data?.usage else { return nil }
        guard usage.state == "reported",
              let account = usage.account,
              let currency = usage.currency,
              let through = usage.through,
              let accountTotals = usage.accountTotals,
              let projectTotals = usage.repositoryTotals
        else {
            // Anything that is not a complete report is unknown, never zero.
            return .unknown(reason: String((usage.reason ?? "GitHub Actions usage is not available.").prefix(300)))
        }
        return .reported(
            ActionsUsage.Report(
                account: account,
                currency: currency,
                through: through,
                accountTotals: accountTotals.totals,
                projectTotals: projectTotals.totals,
                projectedUsage: usage.projectedUsage?.amount,
                projectedBillable: usage.projectedBillable?.amount
            )
        )
    }

    static func decodeConnectionCatalog(_ data: Data) throws -> ConnectionCatalog {
        let envelope: ToolEnvelope<ConnectionsToolData> = try decodeEnvelope(data)
        guard let payload = envelope.data else {
            throw HypervibeClientError.malformedResponse(
                "hv_connections returned no data."
            )
        }

        let connections = payload.connections
            .map { connection in
                ConnectionSummary(
                    provider: connection.provider,
                    scope: connection.scope,
                    status: ConnectionStatus(rawValue: connection.status) ?? .unknown,
                    lastVerifiedAt: parseDate(connection.lastVerifiedAt)
                )
            }
            .sorted {
                if $0.provider == $1.provider {
                    return $0.scope.localizedCaseInsensitiveCompare($1.scope)
                        == .orderedAscending
                }
                return $0.provider.localizedCaseInsensitiveCompare($1.provider)
                    == .orderedAscending
            }

        let providers = payload.availableProviders.flatMap { category, entries in
            entries.map { providerEntry($0, category: category) }
        }.sorted {
            if $0.category == $1.category {
                return $0.displayName.localizedCaseInsensitiveCompare($1.displayName) == .orderedAscending
            }
            return $0.category.localizedCaseInsensitiveCompare($1.category) == .orderedAscending
        }

        return ConnectionCatalog(connections: connections, providers: providers)
    }

    static func decodeConnectionGuidance(_ data: Data) throws -> ConnectionGuidance {
        let envelope: ToolEnvelope<ConnectionDescriptionData> = try decodeEnvelope(data)
        guard let payload = envelope.data else {
            throw HypervibeClientError.malformedResponse("hv_connections returned no setup guidance.")
        }
        return ConnectionGuidance(
            provider: providerEntry(payload.provider, category: "selected"),
            recommendedSetupURL: payload.connectionSetup.recommendedSetupUrl.flatMap(URL.init(string:)),
            credentialExample: payload.connectionSetup.credentialExample,
            projectName: payload.connectionSetup.project,
            scope: payload.connectionSetup.scope
        )
    }

    static func decodeGitHubSignIn(_ data: Data) throws -> GitHubSignInStep {
        let envelope: ToolEnvelope<GitHubSignInStep> = try decodeEnvelope(data)
        guard let step = envelope.data else {
            throw HypervibeClientError.malformedResponse("Hypervibe returned no GitHub sign-in result.")
        }
        return step
    }

    static func decodeConnectionMutation(_ data: Data) throws -> ConnectionMutationResult {
        let envelope: ToolEnvelope<ConnectionMutationToolData> = try decodeEnvelope(data)
        guard let payload = envelope.data else {
            throw HypervibeClientError.malformedResponse("hv_connections returned no data.")
        }
        let removed = payload.removed ?? false
        let status = removed
            ? ConnectionStatus.unknown
            : ConnectionStatus(rawValue: payload.status ?? "") ?? .unknown
        let message = payload.message
            ?? (removed ? "\(payload.provider) connection removed." : "\(payload.provider) connection updated.")
        let identity = payload.identity
            ?? payload.login
            ?? payload.email
            ?? payload.accountId
            ?? payload.workspaceId
            ?? payload.version
        return ConnectionMutationResult(
            provider: payload.provider,
            scope: payload.scope ?? "global",
            status: status,
            message: message,
            identity: identity,
            warnings: envelope.warnings ?? [],
            removed: removed
        )
    }

    static func decodeHostingVariables(_ data: Data) throws -> HostingVariableCatalog {
        let envelope: ToolEnvelope<HostingVariablesToolData> = try decodeEnvelope(data)
        guard let payload = envelope.data else {
            throw HypervibeClientError.malformedResponse("hv_secrets returned no data.")
        }
        let variables = payload.vars.map { name, maskedValue in
            HostingVariableSummary(name: name, maskedValue: maskedValue)
        }.sorted {
            $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
        }
        return HostingVariableCatalog(
            environment: payload.environment,
            service: payload.service,
            variables: variables
        )
    }

    private static func decodeEnvelope<Payload: Decodable>(
        _ data: Data
    ) throws -> ToolEnvelope<Payload> {
        let envelope = try JSONDecoder().decode(ToolEnvelope<Payload>.self, from: data)
        if !envelope.ok {
            throw HypervibeClientError.tool(
                code: envelope.error?.code ?? "UNKNOWN",
                message: envelope.error?.message ?? "Hypervibe returned an unknown error.",
                hint: envelope.hint
            )
        }
        return envelope
    }

    private static func setupLinks(for entry: ConnectionsToolData.Provider) -> [ProviderSetupLink] {
        var links: [ProviderSetupLink] = []
        var seen = Set<String>()
        for link in entry.setupHelpUrls ?? [] {
            guard let url = URL(string: link.url), seen.insert(url.absoluteString).inserted else {
                continue
            }
            links.append(ProviderSetupLink(label: link.label, url: url))
        }
        if let rawURL = entry.setupHelpUrl,
            let url = URL(string: rawURL),
            seen.insert(url.absoluteString).inserted {
            links.append(ProviderSetupLink(label: "Setup guide", url: url))
        }
        return links
    }

    private static func providerEntry(_ entry: ConnectionsToolData.Provider, category: String) -> ProviderCatalogEntry {
        ProviderCatalogEntry(
            name: entry.name,
            displayName: entry.displayName ?? entry.name,
            category: category,
            setupLinks: setupLinks(for: entry),
            tokenType: entry.tokenType,
            requiredPermissions: entry.requiredPermissions ?? [],
            notes: entry.notes ?? [],
            credentialFields: entry.credentialFields?.map { field in
                CredentialField(
                    name: field.name,
                    label: field.label ?? field.name,
                    required: field.required ?? false,
                    sensitive: field.sensitive ?? true,
                    inputKind: CredentialInputKind(rawValue: field.inputKind ?? "secret") ?? .secret,
                    options: field.options ?? [],
                    description: field.description
                )
            },
            defaultScalarKey: entry.defaultScalarKey,
            bootstrap: entry.bootstrap,
            localSetup: entry.localSetup
        )
    }

    private static func resources(for environment: DesiredEnvironment) -> [ResourceSummary] {
        let databaseID = environment.database.map { _ in "database:primary" }
        var resources: [ResourceSummary] = environment.services.keys.sorted().map { name in
            let service = environment.services[name]
            return ResourceSummary(
                id: "service:\(name)",
                kind: .service,
                name: name,
                desiredProvider: environment.hosting.provider,
                relationships: databaseID.map {
                    [ResourceRelationship(kind: .uses, targetResourceID: $0)]
                } ?? [],
                workloadKind: service?.workloadKind ?? "web",
                isPublic: (service?.workloadKind ?? "web") == "web" && service?.isPublic != false,
                healthCheckPath: service?.healthCheckPath
            )
        }

        if let database = environment.database {
            resources.append(
                ResourceSummary(
                    id: databaseID!,
                    kind: .database,
                    name: "database",
                    desiredProvider: database.provider
                )
            )
        }

        for (name, storage) in environment.storage.sorted(by: { $0.key < $1.key }) {
            resources.append(
                ResourceSummary(
                    id: "storage:\(name)",
                    kind: .storage,
                    name: name,
                    desiredProvider: storage.provider,
                    relationships: storage.injectInto.sorted().map {
                        ResourceRelationship(
                            kind: .injectsInto,
                            targetResourceID: "service:\($0)"
                        )
                    }
                )
            )
        }

        for name in environment.queues.keys.sorted() {
            let provider: String
            switch environment.hosting.provider {
            case "cloudrun":
                provider = "gcp-pubsub"
            case "railway":
                provider = environment.database?.provider ?? "postgres"
            default:
                provider = environment.hosting.provider
            }
            resources.append(
                ResourceSummary(
                    id: "queue:\(name)",
                    kind: .queue,
                    name: name,
                    desiredProvider: provider
                )
            )
        }

        if let domain = environment.domain {
            resources.append(
                ResourceSummary(
                    id: "domain:\(domain)",
                    kind: .domain,
                    name: domain,
                    desiredProvider: environment.domainRegistration?.provider
                        ?? environment.hosting.provider
                )
            )
        }

        if environment.deploy?.strategy == "branch" {
            let trigger = environment.deploy?.trigger ?? "ci"
            resources.append(
                ResourceSummary(
                    id: "ci:deploy",
                    kind: .ci,
                    name: "deploy",
                    desiredProvider: trigger == "ci"
                        ? "github-actions"
                        : environment.hosting.provider
                )
            )
        }

        if let ios = environment.ios {
            resources.append(
                ResourceSummary(
                    id: "ios:\(ios.bundleId)",
                    kind: .ios,
                    name: ios.bundleId,
                    desiredProvider: "app-store-connect"
                )
            )
        }

        return resources
    }

    private static func parseDate(_ value: String?) -> Date? {
        guard let value else { return nil }
        let fractionalFormatter = ISO8601DateFormatter()
        fractionalFormatter.formatOptions = [
            .withInternetDateTime,
            .withFractionalSeconds,
        ]
        if let date = fractionalFormatter.date(from: value) {
            return date
        }
        return ISO8601DateFormatter().date(from: value)
    }
}

private struct ToolEnvelope<Payload: Decodable>: Decodable {
    let ok: Bool
    let data: Payload?
    let error: ToolError?
    let hint: String?
    let warnings: [String]?
}

private struct ToolError: Decodable {
    let code: String
    let message: String
}

private struct SpecToolData: Decodable {
    let environmentKeys: [String: String]?
    let project: ProjectReference
    let revision: Int
    let spec: DesiredProjectSpec
}

private struct ProjectReference: Decodable {
    let name: String
    let gitRemoteUrl: String?
}

private struct DesiredProjectSpec: Decodable {
    let primaryEnvironment: String?
    let environments: [String: DesiredEnvironment]
    let github: GitHub?

    struct GitHub: Decodable {
        let enabled: Bool
        let repository: String?
        let canonicalEnvironment: String?
        let actions: [String: Automation]
        let dependencies: Dependencies
        let security: Security

        private enum CodingKeys: String, CodingKey {
            case enabled, repository, canonicalEnvironment, actions, dependencies, security
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            enabled = try container.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
            repository = try container.decodeIfPresent(String.self, forKey: .repository)
            canonicalEnvironment = try container.decodeIfPresent(String.self, forKey: .canonicalEnvironment)
            actions = try container.decodeIfPresent([String: Automation].self, forKey: .actions) ?? [:]
            dependencies = try container.decodeIfPresent(Dependencies.self, forKey: .dependencies) ?? Dependencies()
            security = try container.decodeIfPresent(Security.self, forKey: .security) ?? Security()
        }

        struct Automation: Decodable {
            let kind: String
            let enabled: Bool
            let schedule: Schedule?
            let triggers: Triggers?

            private enum CodingKeys: String, CodingKey { case kind, enabled, schedule, triggers }

            init(from decoder: Decoder) throws {
                let container = try decoder.container(keyedBy: CodingKeys.self)
                kind = try container.decode(String.self, forKey: .kind)
                enabled = try container.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
                schedule = try container.decodeIfPresent(Schedule.self, forKey: .schedule)
                triggers = try container.decodeIfPresent(Triggers.self, forKey: .triggers)
            }
        }

        struct Triggers: Decodable { let schedule: Schedule? }
        struct Schedule: Decodable { let cron: String; let timezone: String? }
        struct VersionUpdate: Decodable {}
        struct Dependencies: Decodable {
            let alerts: Bool
            let securityUpdates: Bool
            let versionUpdates: [VersionUpdate]

            private enum CodingKeys: String, CodingKey {
                case alerts, securityUpdates, versionUpdates
            }

            init() {
                alerts = false
                securityUpdates = false
                versionUpdates = []
            }

            init(from decoder: Decoder) throws {
                let container = try decoder.container(keyedBy: CodingKeys.self)
                alerts = try container.decodeIfPresent(Bool.self, forKey: .alerts) ?? false
                securityUpdates = try container.decodeIfPresent(Bool.self, forKey: .securityUpdates) ?? false
                versionUpdates = try container.decodeIfPresent([VersionUpdate].self, forKey: .versionUpdates) ?? []
            }
        }
        struct Security: Decodable {
            let codeScanning: Bool
            let secretScanning: Bool
            let pushProtection: Bool

            private enum CodingKeys: String, CodingKey {
                case codeScanning, secretScanning, pushProtection
            }

            init() {
                codeScanning = false
                secretScanning = false
                pushProtection = false
            }

            init(from decoder: Decoder) throws {
                let container = try decoder.container(keyedBy: CodingKeys.self)
                codeScanning = try container.decodeIfPresent(Bool.self, forKey: .codeScanning) ?? false
                secretScanning = try container.decodeIfPresent(Bool.self, forKey: .secretScanning) ?? false
                pushProtection = try container.decodeIfPresent(Bool.self, forKey: .pushProtection) ?? false
            }
        }
    }
}

private struct DesiredEnvironment: Decodable {
    let production: Bool?
    let hosting: Hosting
    let services: [String: DesiredService]
    let database: Database?
    let storage: [String: Storage]
    let queues: [String: IgnoredObject]
    let domain: String?
    let domainTarget: DomainTarget?
    let domainRegistration: DomainRegistration?
    let deploy: Deploy?

    struct DomainTarget: Decodable { let environment: String }
    let ios: IOS?

    private enum CodingKeys: String, CodingKey {
        case production
        case hosting
        case services
        case database
        case storage
        case queues
        case domain
        case domainTarget
        case domainRegistration
        case deploy
        case ios
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        production = try container.decodeIfPresent(Bool.self, forKey: .production)
        hosting = try container.decode(Hosting.self, forKey: .hosting)
        services = try container.decodeIfPresent(
            [String: DesiredService].self,
            forKey: .services
        ) ?? [:]
        database = try container.decodeIfPresent(Database.self, forKey: .database)
        storage = try container.decodeIfPresent(
            [String: Storage].self,
            forKey: .storage
        ) ?? [:]
        queues = try container.decodeIfPresent(
            [String: IgnoredObject].self,
            forKey: .queues
        ) ?? [:]
        domain = try container.decodeIfPresent(String.self, forKey: .domain)
        domainTarget = try container.decodeIfPresent(DomainTarget.self, forKey: .domainTarget)
        domainRegistration = try container.decodeIfPresent(
            DomainRegistration.self,
            forKey: .domainRegistration
        )
        deploy = try container.decodeIfPresent(Deploy.self, forKey: .deploy)
        ios = try container.decodeIfPresent(IOS.self, forKey: .ios)
    }

    struct Hosting: Decodable {
        let provider: String
    }

    struct DesiredService: Decodable {
        let workloadKind: String
        let isPublic: Bool?
        let healthCheckPath: String?

        private enum CodingKeys: String, CodingKey {
            case workloadKind
            case isPublic = "public"
            case healthCheckPath
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            workloadKind = try container.decodeIfPresent(
                String.self,
                forKey: .workloadKind
            ) ?? "web"
            isPublic = try container.decodeIfPresent(Bool.self, forKey: .isPublic)
            healthCheckPath = try container.decodeIfPresent(
                String.self,
                forKey: .healthCheckPath
            )
        }
    }

    struct Database: Decodable {
        let provider: String
    }

    struct Storage: Decodable {
        let provider: String
        let injectInto: [String]
    }

    struct DomainRegistration: Decodable {
        let provider: String
    }

    struct Deploy: Decodable {
        let strategy: String
        let trigger: String?
        let branch: String?
        let autoDeploy: Bool?
        let promoteFrom: String?
    }

    struct IOS: Decodable {
        let bundleId: String
    }
}

private typealias Hosting = DesiredEnvironment.Hosting
private typealias Database = DesiredEnvironment.Database
private typealias Storage = DesiredEnvironment.Storage
private typealias DomainRegistration = DesiredEnvironment.DomainRegistration
private typealias Deploy = DesiredEnvironment.Deploy
private typealias IOS = DesiredEnvironment.IOS

private struct CloudChecks: Decodable {
    struct Workload: Decodable {
        let service: String
        let kind: String
        let deployment: String
        let activity: String
    }
    struct Alarms: Decodable {
        struct Alarm: Decodable { let name: String; let state: String }
        let state: String
        let alarms: [Alarm]?
    }
    struct Backups: Decodable {
        struct Database: Decodable { let status: String }
        struct Bucket: Decodable { let storageName: String; let status: String }
        let database: Database?
        let buckets: [Bucket]?
    }
    struct Warning: Decodable { let monthlyAmount: Decimal; let currency: String }
    struct Spend: Decodable { let state: String; let currency: String?; let monthToDate: Decimal? }
    let workloads: [Workload]?
    let alarms: Alarms?
    let nativeBackups: Backups?
    let requestedSpendWarning: Warning?
    let spend: Spend?

    var alerts: [String] {
        var messages: [String] = []
        for row in workloads ?? [] {
            // Running worker failures already have their own wake-up and activity details.
            if row.kind == "worker" && row.activity == "failed" { continue }
            if row.deployment == "failed" { messages.append("\(row.service) deployment failed") }
            else if row.activity == "failed" { messages.append("\(row.service) failed") }
        }
        if alarms?.state == "reported" {
            for alarm in alarms?.alarms ?? [] where alarm.state == "firing" {
                messages.append("Alarm firing · \(alarm.name)")
            }
        }
        if nativeBackups?.database?.status == "overdue" { messages.append("Database backup overdue") }
        for bucket in nativeBackups?.buckets ?? [] where bucket.status == "overdue" {
            messages.append("\(bucket.storageName) backup overdue")
        }
        if let warning = requestedSpendWarning, spend?.state == "reported",
           let amount = spend?.monthToDate, let currency = spend?.currency,
           warning.currency == currency || warning.currency == "billing account currency",
           amount >= warning.monthlyAmount {
            messages.append("Monthly spending reached the \(currency) \(warning.monthlyAmount) warning")
        }
        return messages
    }
}

private struct StatusToolData: Decodable {
    let checks: CloudChecks
    let engine: String?
    let workers: [Worker]?
    let verified: Bool
    let inSync: Bool
    let drift: [DriftAction]
    let unmanaged: CountedItems
    let blocked: [Block]
    let inputRequired: CountedItems
    let observedAt: String?
    let services: [Service]?
    let partial: Bool
    let retainedDatabases: [RetainedDatabase]?
    let backupReadiness: BackupReadiness?

    private enum CodingKeys: String, CodingKey {
        case engine
        case workers
        case verified
        case inSync
        case drift
        case unmanaged
        case blocked
        case inputRequired
        case observedAt
        case services
        case partial
        case retainedDatabases
        case backupReadiness
    }

    struct RetainedDatabase: Decodable {
        let provider: String?
        let externalId: String?
        let observation: String
        let status: String?
    }

    struct BackupReadiness: Decodable {
        let ready: Bool
        let gaps: [String]?
    }

    /// The facts an incomplete answer did return, in plain words.
    var partialEvidence: [String]? {
        var facts = (retainedDatabases ?? []).map { database -> String in
            let name = ["Database", database.externalId, database.provider.map { "(\($0))" }]
                .compactMap { $0 }.joined(separator: " ")
            guard database.observation == "present" else { return "\(name): not verified" }
            return "\(name): present" + (database.status.map { ", \($0)" } ?? "")
        }
        if let backupReadiness {
            let gaps = (backupReadiness.gaps ?? []).joined(separator: " ")
            facts.append(backupReadiness.ready ? "Backups: ready" : "Backups: not ready." + (gaps.isEmpty ? "" : " \(gaps)"))
        }
        if checks.alarms?.state == "unknown" || checks.alarms?.alarms?.contains(where: { $0.state == "no-data" }) == true {
            facts.append("Some alarm readings are unavailable.")
        }
        if checks.nativeBackups?.database?.status == "unknown" { facts.append("Database backup not verified.") }
        for bucket in checks.nativeBackups?.buckets ?? [] where bucket.status == "unknown" {
            facts.append("\(bucket.storageName) backup not verified.")
        }
        return facts.isEmpty ? nil : facts
    }

    init(from decoder: Decoder) throws {
        checks = try CloudChecks(from: decoder)
        let container = try decoder.container(keyedBy: CodingKeys.self)
        engine = try container.decodeIfPresent(String.self, forKey: .engine)
        partial = try container.decodeIfPresent(Bool.self, forKey: .partial) ?? false
        retainedDatabases = try container.decodeIfPresent([RetainedDatabase].self, forKey: .retainedDatabases)
        backupReadiness = try container.decodeIfPresent(BackupReadiness.self, forKey: .backupReadiness)
        if engine == "opentofu" {
            verified = false
            inSync = false
            if let marker = try? container.decode(String.self, forKey: .workers), marker == "not read" {
                workers = nil
            } else {
                workers = try container.decode([Worker].self, forKey: .workers)
            }
        } else if partial {
            // An answer that says it is incomplete carries facts, not a verdict.
            verified = false
            inSync = false
            workers = nil
        } else {
            // Missing lifecycle evidence is still malformed, not implicit success.
            verified = try container.decode(Bool.self, forKey: .verified)
            inSync = try container.decode(Bool.self, forKey: .inSync)
            workers = nil
        }
        drift = try container.decodeIfPresent([DriftAction].self, forKey: .drift) ?? []
        unmanaged = try container.decodeIfPresent(
            CountedItems.self,
            forKey: .unmanaged
        ) ?? CountedItems()
        blocked = try container.decodeIfPresent([Block].self, forKey: .blocked) ?? []
        inputRequired = try container.decodeIfPresent(
            CountedItems.self,
            forKey: .inputRequired
        ) ?? CountedItems()
        observedAt = try container.decodeIfPresent(String.self, forKey: .observedAt)
        services = try container.decodeIfPresent([Service].self, forKey: .services)
    }

    struct Block: Decodable {
        let provider: String
    }

    struct Worker: Decodable {
        let service: String
        let mode: String
        let instances: Int?
        let activity: String?
        let running: Int?
        let waker: Waker?

        struct Waker: Decodable {
            let state: String?
            let lastRunAt: String?
            let pendingWork: Int?
            let readError: String?
        }
    }

    struct DriftAction: Decodable {
        let type: String?
        let resource: Resource?
        let reason: String?
        let diff: [FieldDiff]?

        /// Only the setting's name is kept; old and new values are discarded.
        struct FieldDiff: Decodable {
            let field: String
        }

        struct Resource: Decodable {
            let kind: String
            let name: String
            let provider: String
        }
    }

    struct Service: Decodable {
        let name: String
        let status: String
        let url: String?
        let customDomains: [String]?
    }
}

private struct RunsToolData: Decodable {
    let runs: [Run]

    struct Run: Decodable {
        let id: String
        let environment: String?
        let historicalEnvironment: Bool?
        let type: String
        let status: String
        let startedAt: String?
        let completedAt: String?
    }
}

private struct CIStatusToolData: Decodable {
    let ciProvider: String?
    let definitions: [Definition]

    private enum CodingKeys: String, CodingKey {
        case ciProvider, definitions
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ciProvider = try container.decodeIfPresent(String.self, forKey: .ciProvider)
        definitions = try container.decodeIfPresent(
            [Definition].self,
            forKey: .definitions
        ) ?? []
    }

    struct Definition: Decodable {
        let id: String
        let name: String
        let path: String?
        let state: String

        private enum CodingKeys: String, CodingKey {
            case id, name, path, state
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            if let stringID = try? container.decode(String.self, forKey: .id) {
                id = stringID
            } else {
                id = String(try container.decode(Int.self, forKey: .id))
            }
            name = try container.decode(String.self, forKey: .name)
            path = try container.decodeIfPresent(String.self, forKey: .path)
            state = try container.decodeIfPresent(String.self, forKey: .state) ?? "unknown"
        }
    }
}

private struct DirectDeploymentToolData: Decodable {
    let status: String
    let message: String?
    let planId: String?
    let applyRunId: String?
    let runId: String?
    let primaryUrl: String?
}

private struct CIDeploymentToolData: Decodable {
    let run: Run?

    struct Run: Decodable {
        let id: String
        let phase: String?
        let webUrl: String?

        private enum CodingKeys: String, CodingKey {
            case id, phase, webUrl
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            if let stringID = try? container.decode(String.self, forKey: .id) {
                id = stringID
            } else {
                id = String(try container.decode(Int.self, forKey: .id))
            }
            phase = try container.decodeIfPresent(String.self, forKey: .phase)
            webUrl = try container.decodeIfPresent(String.self, forKey: .webUrl)
        }
    }
}

private struct HealthToolData: Decodable {
    let service: String?
    let check: Check

    struct Check: Decodable {
        let url: String
        let ok: Bool
        let status: Int?
        let latencyMs: Int
    }
}

private struct UpgradeToolData: Decodable {
    let sqlite: SQLite

    struct SQLite: Decodable {
        let needsMigration: Bool
    }
}

private struct ConnectionNeedsToolData: Decodable {
    let connections: [Need]

    struct Need: Decodable {
        let provider: String
        let status: String
        let scope: String?
        let environments: [String]?
        let reasons: [String]?
        let guidance: String?
    }
}

private struct ConnectionsToolData: Decodable {
    let connections: [Connection]
    let availableProviders: [String: [Provider]]

    private enum CodingKeys: String, CodingKey {
        case connections
        case availableProviders
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        connections = try container.decodeIfPresent([Connection].self, forKey: .connections) ?? []
        availableProviders = try container.decodeIfPresent(
            [String: [Provider]].self,
            forKey: .availableProviders
        ) ?? [:]
    }

    struct Connection: Decodable {
        let provider: String
        let scope: String
        let status: String
        let lastVerifiedAt: String?
    }

    struct Provider: Decodable {
        let name: String
        let displayName: String?
        let setupHelpUrl: String?
        let setupHelpUrls: [SetupLink]?
        let tokenType: String?
        let requiredPermissions: [String]?
        let notes: [String]?
        let credentialFields: [Field]?
        let defaultScalarKey: String?
        let bootstrap: ProviderBootstrap?
        let localSetup: ProviderLocalSetup?
    }

    struct SetupLink: Decodable {
        let label: String
        let url: String
    }

    struct Field: Decodable {
        let name: String
        let label: String?
        let required: Bool?
        let sensitive: Bool?
        let inputKind: String?
        let options: [String]?
        let description: String?
    }
}

private struct ConnectionDescriptionData: Decodable {
    let provider: ConnectionsToolData.Provider
    let connectionSetup: Setup

    struct Setup: Decodable {
        let recommendedSetupUrl: String?
        let credentialExample: String
        let project: String?
        let scope: String?
    }
}

private struct ConnectionMutationToolData: Decodable {
    let provider: String
    let scope: String?
    let status: String?
    let message: String?
    let identity: String?
    let login: String?
    let email: String?
    let accountId: String?
    let workspaceId: String?
    let version: String?
    let removed: Bool?
}

private struct HostingVariablesToolData: Decodable {
    let environment: String
    let service: String
    let vars: [String: String]
}

private struct IgnoredObject: Decodable {
    init(from decoder: Decoder) throws {
        _ = try DiscardedValue(from: decoder)
    }
}

private struct CountedItems: Decodable {
    let count: Int

    init() {
        count = 0
    }

    init(from decoder: Decoder) throws {
        var container = try decoder.unkeyedContainer()
        var count = 0
        while !container.isAtEnd {
            _ = try container.decode(DiscardedValue.self)
            count += 1
        }
        self.count = count
    }
}

private struct DiscardedValue: Decodable {
    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            return
        }
        if (try? container.decode(Bool.self)) != nil
            || (try? container.decode(Int.self)) != nil
            || (try? container.decode(Double.self)) != nil
            || (try? container.decode(String.self)) != nil {
            return
        }
        if (try? container.decode([DiscardedValue].self)) != nil
            || (try? container.decode([String: DiscardedValue].self)) != nil {
            return
        }
        throw DecodingError.dataCorruptedError(
            in: container,
            debugDescription: "Unsupported JSON value."
        )
    }
}

private struct ActionsUsageToolData: Decodable {
    let usage: Usage?

    struct Usage: Decodable {
        let state: String
        let reason: String?
        let account: String?
        let currency: String?
        let through: String?
        let accountTotals: Totals?
        let repositoryTotals: Totals?
        let projectedUsage: Estimate?
        let projectedBillable: Estimate?
    }

    struct Totals: Decodable {
        let minutes: Double
        let usage: Double
        let billable: Double

        var totals: ActionsUsage.Totals {
            ActionsUsage.Totals(minutes: Int(minutes.rounded()), usage: usage, billable: billable)
        }
    }

    /// A number, or the word "unknown" early in the month.
    struct Estimate: Decodable {
        let amount: Double?

        init(from decoder: Decoder) throws {
            amount = try? decoder.singleValueContainer().decode(Double.self)
        }
    }
}
