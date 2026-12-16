import Foundation
import Darwin
import MCP
#if canImport(System)
import System
#else
import SystemPackage
#endif

public enum HypervibeClientError: LocalizedError, Equatable, Sendable {
    case invalidRepository
    case invalidExecutable
    case launchFailed
    case processExited(Int32)
    /// The app's bundled Hypervibe is older than the data already on this Mac.
    case appOlderThanData
    case processTerminated(Int32)
    case incompatibleTools([String])
    case missingStructuredContent(String)
    case malformedResponse(String)
    case invalidDeployment(String)
    case timedOut(String)
    case tool(code: String, message: String, hint: String?)

    public var errorDescription: String? {
        switch self {
        case .invalidRepository:
            return "The configured repository directory does not exist."
        case .invalidExecutable:
            return "The configured Hypervibe executable is missing or not executable."
        case .launchFailed:
            return "Hypervibe could not be launched."
        case .processExited(let status):
            return "Hypervibe exited before the refresh completed (status \(status))."
        case .appOlderThanData:
            return "This copy of Hypervibe is older than the Hypervibe data on this Mac, so it can't read your projects. Update Hypervibe, then try Refresh again."
        case .processTerminated(let signal):
            return "Hypervibe crashed before the refresh completed (signal \(signal)). Update or reinstall Hypervibe, then try Refresh again."
        case .incompatibleTools(let missing):
            return "This Hypervibe executable is missing: \(missing.joined(separator: ", "))."
        case .missingStructuredContent(let tool):
            return "\(tool) returned no structured response."
        case .malformedResponse(let message):
            return message
        case .invalidDeployment(let message):
            return message
        case .timedOut(let operation):
            return "Hypervibe timed out while \(operation). Check the configured runtime and try Refresh again."
        case .tool(_, let message, let hint):
            if let hint, !hint.isEmpty {
                return "\(message)\n\n\(hint)"
            }
            return message
        }
    }
}

func makeMCPServerInputPipe() throws -> Pipe {
    let pipe = Pipe()
    guard fcntl(pipe.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) != -1 else {
        throw HypervibeClientError.launchFailed
    }
    return pipe
}

public actor HypervibeMCPClient {
    private let encoder = JSONEncoder()
    private let handshakeTimeout: Duration
    private let toolTimeout: Duration
    public nonisolated let clientVersion: String

    public init(
        clientVersion: String,
        handshakeTimeout: Duration = .seconds(15),
        toolTimeout: Duration = .seconds(90)
    ) {
        let normalized = clientVersion.trimmingCharacters(in: .whitespacesAndNewlines)
        self.clientVersion = normalized.isEmpty ? "development" : normalized
        self.handshakeTimeout = handshakeTimeout
        self.toolTimeout = toolTimeout
    }

    public func probe(project: CompanionProject) async throws -> CompanionProjectReadiness {
        let specURL = URL(fileURLWithPath: project.repositoryPath)
            .standardizedFileURL
            .appendingPathComponent(".hypervibe/spec.json", isDirectory: false)
        return try await withSession(
            project: project,
            requiredTools: ["hv_spec"]
        ) { client -> CompanionProjectReadiness in
            // A legacy single-project local cache must not make an unrelated
            // repository look initialized. The repo-backed spec is the shared
            // project identity; chat can create it with hv_spec.
            guard FileManager.default.fileExists(atPath: specURL.path) else {
                return CompanionProjectReadiness.uninitialized
            }
            do {
                _ = try await self.call(
                    client: client,
                    tool: "hv_spec",
                    arguments: [:]
                )
                return CompanionProjectReadiness.initialized
            } catch HypervibeClientError.tool(let code, _, _) where code == "NOT_FOUND" {
                return CompanionProjectReadiness.uninitialized
            }
        }
    }

    public func refresh(
        project: CompanionProject,
        previous: ProjectSnapshot? = nil,
        environmentKey: String? = nil,
        progress: (@MainActor @Sendable (ProjectSnapshot) async -> Void)? = nil
    ) async throws -> CompanionRefresh {
        try await withSession(
            project: project,
            requiredTools: [
                "hv_spec",
                "hv_status",
                "hv_health",
            ]
        ) { client in
            let specData = try await self.call(
                client: client,
                tool: "hv_spec",
                arguments: [:]
            )
            let topology = try HypervibeResponseMapper.decodeTopology(specData)
            let enabled = project.enabledEnvironments.map(Set.init)
            let environments = topology.environments.filter { enabled?.contains($0.name) ?? true }
            let attemptedAt = Date()
            let spec = ProjectSnapshot(projectID: project.id, projectName: topology.projectName,
                generatedAt: attemptedAt, environments: environments, recentRuns: [], github: topology.github)
            let target = spec.selectedEnvironment(environmentKey)
            try Task.checkCancellation()
            await progress?(spec)

            // The chosen environment first, then the rest so every tab has a status.
            // An environment that handed its address on is paused and needs no read.
            // A chosen environment that no longer exists checks nothing.
            let order = target.map { target in
                [target] + spec.orderedEnvironments.filter { $0.id != target.id && $0.trafficTarget == nil }
            } ?? []
            var checked: [String: EnvironmentSnapshot] = [:]
            var result = spec
            var runs: [RecentRunSummary]? = []
            var recent: [RecentRunSummary] = []
            for environment in order {
                let previousObservation = previous?.selectedEnvironment(environment.releaseKey)?.observation
                // Calling an address wakes a sleeping app, so only the chosen
                // environment and production are called; nil records the rest as not called.
                var endpointHealth: [PublicEndpointHealth]? =
                    environment.id == target?.id || environment.isProductionTarget ? [] : nil
                func snapshot(_ observation: ObservationSummary?) -> ProjectSnapshot {
                    var current = checked
                    current[environment.id] = EnvironmentSnapshot(
                        name: environment.name, environmentKey: environment.environmentKey,
                        specRevision: environment.specRevision, resources: environment.resources,
                        production: environment.production, isPrimary: environment.isPrimary,
                        deployment: environment.deployment, observation: observation,
                        publicEndpointHealth: endpointHealth,
                        publicDomain: environment.publicDomain, trafficTarget: environment.trafficTarget
                    )
                    return ProjectSnapshot(projectID: project.id, projectName: topology.projectName,
                        generatedAt: attemptedAt, environments: environments.map { current[$0.id] ?? $0 },
                        recentRuns: recent, github: topology.github)
                }
                for resource in environment.resources where
                    endpointHealth != nil
                    && resource.kind == .service
                    && resource.isPublic == true {
                    do {
                        let healthData = try await self.call(
                            client: client,
                            tool: "hv_health",
                            arguments: [
                                "project": .string(topology.projectName),
                                "env": .string(environment.name),
                                "service": .string(resource.name),
                                "publicEndpointOnly": true,
                            ], timeout: .seconds(22)
                        )
                        endpointHealth?.append(
                            try HypervibeResponseMapper.decodePublicEndpointHealth(
                                healthData,
                                fallbackService: resource.name,
                                checkedAt: attemptedAt
                            )
                        )
                        await progress?(snapshot(nil))
                    } catch {
                        // Missing checks appear by name as unverified, never as an outage.
                        try Task.checkCancellation()
                    }
                }

                let observation: ObservationSummary
                do {
                    let statusData = try await self.call(
                        client: client,
                        tool: "hv_status",
                        arguments: [
                            "project": .string(topology.projectName),
                            "env": .string(environment.name),
                        ], timeout: .seconds(15)
                    )
                    observation = try HypervibeResponseMapper.decodeObservation(
                        statusData,
                        attemptedAt: attemptedAt,
                        previous: previousObservation
                    )
                } catch {
                    try Task.checkCancellation()
                    observation = HypervibeResponseMapper.failedObservation(
                        attemptedAt: attemptedAt,
                        previous: previousObservation
                    )
                }
                result = snapshot(observation)
                await progress?(result)

                // Ancillary reads must never hold up or discard a service check.
                if environment.id == target?.id {
                    do {
                        let data = try await self.call(client: client, tool: "hv_runs",
                            arguments: ["action": "list", "project": .string(topology.projectName),
                                        "env": .string(environment.name), "limit": 10], timeout: .seconds(5))
                        recent = try HypervibeResponseMapper.decodeRuns(data)
                        runs = recent
                        result = snapshot(observation)
                    } catch {
                        try Task.checkCancellation()
                        runs = nil
                    }
                }
                checked = Dictionary(uniqueKeysWithValues: result.environments.filter { checked[$0.id] != nil || $0.id == environment.id }.map { ($0.id, $0) })
            }
            let names = Set([target?.name].compactMap { $0 })
            let connections: [ConnectionNeed]?
            do {
                let data = try await self.call(client: client, tool: "hv_connections",
                    arguments: Self.connectionNeedsArguments(projectName: topology.projectName), timeout: .seconds(5))
                connections = try HypervibeResponseMapper.decodeConnectionNeeds(data)
            } catch {
                try Task.checkCancellation()
                connections = nil
            }
            let signIns: ProjectSignIns?
            do {
                let data = try await self.call(client: client, tool: "hv_connections",
                    arguments: ["view": "sign-ins", "project": .string(topology.projectName)], timeout: .seconds(5))
                signIns = try HypervibeResponseMapper.decodeProjectSignIns(data)
            } catch {
                try Task.checkCancellation()
                signIns = nil
            }
            var activity = ProjectActivity()
            if topology.hasGitHub {
                do {
                    let data = try await self.call(client: client, tool: "hv_ci_status",
                        arguments: ["project": .string(topology.projectName), "include": ["activity"]], timeout: .seconds(5))
                    activity = try HypervibeResponseMapper.decodeActivity(data, environments: names)
                } catch {
                    try Task.checkCancellation()
                    activity.unavailable.append("GitHub activity")
                }
            }
            if runs == nil { activity.unavailable.append("Local activity") }
            activity.includeDeployments(runs ?? [], environments: names)
            result.preserveNotificationBaseline(from: previous)
            return CompanionRefresh(
                snapshot: result,
                connections: connections ?? [],
                connectionsChecked: connections != nil,
                activity: activity,
                signIns: signIns
            )
        }
    }

    /// Opens the cloud's sign-in page and waits for the person to finish. The page is served by
    /// this session, so the session stays open until the sign-in ends or five minutes pass.
    public func signIn(project: CompanionProject, projectName: String, provider: String) async throws {
        try await withSession(project: project, requiredTools: ["hv_connections"]) { client in
            for _ in 0..<60 {
                let data = try await self.call(client: client, tool: "hv_connections", arguments: [
                    "action": "login", "project": .string(projectName), "provider": .string(provider),
                ])
                if try HypervibeResponseMapper.decodeSignInFinished(data) { return }
                try await Task.sleep(for: .seconds(5))
            }
            throw HypervibeClientError.malformedResponse("The sign-in was not finished. Try again.")
        }
    }

    public func signOut(project: CompanionProject, projectName: String, provider: String) async throws {
        try await withSession(project: project, requiredTools: ["hv_connections"]) { client in
            _ = try await self.call(client: client, tool: "hv_connections", arguments: [
                "action": "logout", "project": .string(projectName), "provider": .string(provider),
            ])
        }
    }

    public func cloudAccounts(launcher: URL) async throws -> CloudAccounts {
        // The server opens a database and can renew GitHub access before a command.
        // This machine-wide check should never open a project's saved connections.
        let files = FileManager.default
        let scratch = files.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try files.createDirectory(at: scratch, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer {
            do { try files.removeItem(at: scratch) }
            catch { NSLog("Could not remove temporary Hypervibe account check data.") }
        }
        return try await withSession(executableURL: launcher, dataDirectory: scratch.path, requiredTools: ["hv_connections"]) { client in
            let data = try await self.call(
                client: client, tool: "hv_connections", arguments: ["view": "cloud-accounts"]
            )
            return try HypervibeResponseMapper.decodeCloudAccounts(data)
        }
    }

    public func connectionCatalog(project: CompanionProject) async throws -> ConnectionCatalog {
        try await withSession(project: project, requiredTools: ["hv_connections"]) { client in
            let data = try await self.call(
                client: client,
                tool: "hv_connections",
                arguments: ["repositoryContext": .bool(true)]
            )
            let catalog = try HypervibeResponseMapper.decodeConnectionCatalog(data)
            guard !catalog.providers.isEmpty || !catalog.connections.isEmpty else {
                throw HypervibeClientError.malformedResponse("Hypervibe returned no providers for this project.")
            }
            return catalog
        }
    }

    public func actionsUsage(project: CompanionProject, projectName: String) async throws -> ActionsUsage {
        try await withSession(project: project, requiredTools: ["hv_ci_status"]) { client in
            let data = try await self.call(client: client, tool: "hv_ci_status",
                arguments: Self.actionsUsageArguments(projectName: projectName))
            guard let usage = try HypervibeResponseMapper.decodeActionsUsage(data) else {
                throw HypervibeClientError.malformedResponse("GitHub Actions usage is unavailable.")
            }
            return usage
        }
    }

    static func actionsUsageArguments(projectName: String) -> [String: Value] {
        ["project": .string(projectName), "include": .array([.string("usage")])]
    }

    static func connectionNeedsArguments(projectName: String) -> [String: Value] {
        ["project": .string(projectName), "view": "requirements"]
    }

    /// The accounts this project needs, re-read after one is added or removed.
    public func connectionNeeds(
        project: CompanionProject,
        projectName: String
    ) async throws -> [ConnectionNeed] {
        try await withSession(project: project, requiredTools: ["hv_connections"]) { client in
            let data = try await self.call(
                client: client,
                tool: "hv_connections",
                arguments: Self.connectionNeedsArguments(projectName: projectName)
            )
            return try HypervibeResponseMapper.decodeConnectionNeeds(data)
        }
    }

    public func describeConnection(
        project: CompanionProject,
        provider: String,
        scope: String? = nil
    ) async throws -> ConnectionGuidance {
        try await withSession(project: project, requiredTools: ["hv_connections"]) { client in
            var arguments = await self.mutationArguments(action: "describe", provider: provider, scope: scope)
            arguments["repositoryContext"] = .bool(true)
            let data = try await self.call(client: client, tool: "hv_connections", arguments: arguments)
            return try HypervibeResponseMapper.decodeConnectionGuidance(data)
        }
    }

    public func connectGitHub(project: CompanionProject, projectName: String?) async throws -> GitHubSignInStep {
        try await withSession(project: project, requiredTools: ["hv_connections"]) { client in
            var arguments: [String: Value] = ["provider": .string("github"), "action": .string("connect")]
            if let projectName { arguments["project"] = .string(projectName) }
            let data = try await self.call(client: client, tool: "hv_connections", arguments: arguments)
            return try HypervibeResponseMapper.decodeGitHubSignIn(data)
        }
    }

    public func addConnection(
        project: CompanionProject,
        request: ConnectionRequest
    ) async throws -> ConnectionMutationResult {
        try await connectionMutation(
            project: project,
            arguments: request.toolArguments()
        )
    }

    public func verifyConnection(
        project: CompanionProject,
        provider: String,
        scope: String? = nil
    ) async throws -> ConnectionMutationResult {
        try await connectionMutation(
            project: project,
            arguments: mutationArguments(action: "verify", provider: provider, scope: scope)
        )
    }

    public func removeConnection(
        project: CompanionProject,
        provider: String,
        scope: String? = nil
    ) async throws -> ConnectionMutationResult {
        try await connectionMutation(
            project: project,
            arguments: mutationArguments(action: "remove", provider: provider, scope: scope)
        )
    }

    public func hostingVariables(
        project: CompanionProject,
        targets: [HostingVariableTarget]
    ) async throws -> HostingVariableInventory {
        try await withSession(project: project, requiredTools: ["hv_secrets"]) { client in
            var catalogs: [HostingVariableTarget: HostingVariableCatalog] = [:]
            var failures: [HostingVariableTarget: String] = [:]
            for target in targets {
                do {
                    let data = try await self.call(
                        client: client,
                        tool: "hv_secrets",
                        arguments: [
                            "project": .string(project.displayName),
                            "env": .string(target.environment),
                            "service": .string(target.service),
                        ]
                    )
                    catalogs[target] = try HypervibeResponseMapper.decodeHostingVariables(data)
                } catch {
                    failures[target] = Self.variableFailureMessage(error)
                }
            }
            return HostingVariableInventory(catalogs: catalogs, failures: failures)
        }
    }

    public func prepareProductionDeployment(
        project: CompanionProject,
        environment: EnvironmentSnapshot
    ) async throws -> ProductionDeploymentPreparation {
        guard environment.deploymentKnown else {
            throw HypervibeClientError.invalidDeployment(
                "The deployment settings for \(environment.name) have not been read yet. Refresh the project, then try again."
            )
        }
        guard let production = environment.production else {
            throw HypervibeClientError.invalidDeployment(
                "Refresh the project to read its live environment settings. If the environment has no recorded role, review its settings in Hypervibe."
            )
        }
        guard production else {
            throw HypervibeClientError.invalidDeployment(
                "\(environment.name) is configured as a preview environment."
            )
        }
        let branch = environment.deployment?.branch ?? "main"
        guard environment.deployment?.usesManagedCI == true else {
            return ProductionDeploymentPreparation(
                mechanism: .direct,
                environment: environment.releaseKey,
                specRevision: environment.specRevision,
                branch: branch
            )
        }

        return try await withSession(
            project: project,
            requiredTools: ["hv_ci_status"]
        ) { client in
            let data = try await self.call(
                client: client,
                tool: "hv_ci_status",
                arguments: [
                    "project": .string(project.displayName),
                    "include": .array([.string("definitions")]),
                ]
            )
            let catalog = try HypervibeResponseMapper.decodeCIDefinitionCatalog(data)
            return ProductionDeploymentPreparation(
                mechanism: .managedCI,
                environment: environment.releaseKey,
                specRevision: environment.specRevision,
                branch: branch,
                hostingProvider: environment.resources.first { $0.kind == .service }?.desiredProvider,
                definitions: catalog.definitions,
                requiresExactRefSHA: catalog.usesCanonicalBindings
            )
        }
    }

    public func deployProduction(
        project: CompanionProject,
        environment: EnvironmentSnapshot,
        preparation: ProductionDeploymentPreparation,
        definitionID: String? = nil,
        commitSHA: String? = nil
    ) async throws -> ProductionDeploymentResult {
        guard environment.deploymentKnown,
            environment.isProductionTarget,
            preparation.environment == environment.releaseKey,
            preparation.specRevision == environment.specRevision else {
            throw HypervibeClientError.invalidDeployment(
                "Production deployment details are stale. Close this window and try again."
            )
        }

        switch preparation.mechanism {
        case .direct:
            return try await withSession(project: project, requiredTools: ["hv_deploy"]) {
                client in
                let data = try await self.call(
                    client: client,
                    tool: "hv_deploy",
                    arguments: Self.directDeploymentArguments(
                        projectName: project.displayName,
                        environment: environment.name
                    )
                )
                return try HypervibeResponseMapper.decodeDirectDeployment(data)
            }

        case .managedCI:
            guard let definitionID,
                let definition = preparation.eligibleDefinitions.first(where: {
                    $0.id == definitionID
                }) else {
                throw HypervibeClientError.invalidDeployment(
                    "Choose the reviewed production CI definition before deploying."
                )
            }
            let sha = commitSHA?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard sha.range(
                of: "^[0-9a-fA-F]{40}$",
                options: .regularExpression
            ) != nil else {
                throw HypervibeClientError.invalidDeployment(
                    "Enter the full 40-character SHA of the reviewed release commit."
                )
            }

            return try await withSession(
                project: project,
                requiredTools: ["hv_ci_trigger"]
            ) { client in
                let data = try await self.call(
                    client: client,
                    tool: "hv_ci_trigger",
                    arguments: Self.ciDeploymentArguments(
                        projectName: project.displayName,
                        environment: environment.releaseKey,
                        preparation: preparation,
                        definition: definition,
                        commitSHA: sha
                    )
                )
                return try HypervibeResponseMapper.decodeCIDeployment(data)
            }
        }
    }

    static func directDeploymentArguments(
        projectName: String,
        environment: String
    ) -> [String: Value] {
        [
            "project": .string(projectName),
            "env": .string(environment),
            "confirm": .bool(true),
        ]
    }

    static func ciDeploymentArguments(
        projectName: String,
        environment: String,
        preparation: ProductionDeploymentPreparation,
        definition: CIDefinitionSummary,
        commitSHA: String
    ) -> [String: Value] {
        var inputs: [String: Value] = [
            "commit_sha": .string(commitSHA),
        ]
        if !definition.isExplicitlyScoped(to: environment, hostingProvider: preparation.hostingProvider) {
            inputs["environment"] = .string(environment)
        }
        var arguments: [String: Value] = [
            "project": .string(projectName),
            "definition": .string(definition.id),
            "ref": .string(preparation.branch),
            "inputs": .object(inputs),
        ]
        if preparation.requiresExactRefSHA {
            arguments["sha"] = .string(commitSHA)
        }
        return arguments
    }

    private func connectionMutation(
        project: CompanionProject,
        arguments: [String: Value]
    ) async throws -> ConnectionMutationResult {
        try await withSession(project: project, requiredTools: ["hv_connections"]) { client in
            let data = try await self.call(
                client: client,
                tool: "hv_connections",
                arguments: arguments
            )
            return try HypervibeResponseMapper.decodeConnectionMutation(data)
        }
    }

    private func mutationArguments(
        action: String,
        provider: String,
        scope: String?
    ) -> [String: Value] {
        var arguments: [String: Value] = [
            "action": .string(action),
            "provider": .string(provider),
        ]
        if let scope = scope?.trimmingCharacters(in: .whitespacesAndNewlines),
            !scope.isEmpty,
            scope.caseInsensitiveCompare("global") != .orderedSame {
            arguments["scope"] = .string(scope)
        }
        return arguments
    }

    private static func variableFailureMessage(_ error: Error) -> String {
        if let localized = error as? LocalizedError,
            let description = localized.errorDescription,
            !description.isEmpty {
            return description
        }
        return "Hypervibe could not read this target."
    }

    private func withSession<Result: Sendable>(
        project: CompanionProject,
        requiredTools: [String],
        operation: (Client) async throws -> Result
    ) async throws -> Result {
        let repositoryURL = URL(fileURLWithPath: project.repositoryPath)
            .standardizedFileURL
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(
            atPath: repositoryURL.path,
            isDirectory: &isDirectory
        ), isDirectory.boolValue else {
            throw HypervibeClientError.invalidRepository
        }

        let executableURL = URL(fileURLWithPath: project.hypervibeExecutablePath)
            .standardizedFileURL
        return try await withSession(
            executableURL: executableURL, arguments: project.hypervibeArguments ?? [],
            directory: repositoryURL, dataDirectory: project.hypervibeDataDirectory,
            requiredTools: requiredTools, operation: operation
        )
    }

    private func withSession<Result: Sendable>(
        executableURL: URL,
        arguments: [String] = [],
        directory: URL? = nil,
        dataDirectory: String? = nil,
        requiredTools: [String],
        operation: (Client) async throws -> Result
    ) async throws -> Result {
        guard FileManager.default.isExecutableFile(atPath: executableURL.path) else {
            throw HypervibeClientError.invalidExecutable
        }

        let process = Process()
        let terminationObservation = ProcessTerminationObservation()
        process.executableURL = executableURL
        process.arguments = arguments
        process.currentDirectoryURL = directory ?? URL(fileURLWithPath: "/")
        var environment = ProcessInfo.processInfo.environment
        environment.removeValue(forKey: "HYPERVIBE_DATA_DIR")
        if directory == nil {
            // Finder's PATH normally omits Homebrew, where Azure's default login looks for az.
            let path = environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
            environment["PATH"] = path + ":/opt/homebrew/bin:/usr/local/bin"
        }
        if let dataDirectory = dataDirectory?
            .trimmingCharacters(in: .whitespacesAndNewlines),
            !dataDirectory.isEmpty {
            environment["HYPERVIBE_DATA_DIR"] = dataDirectory
        }
        process.environment = environment

        let serverInput = try makeMCPServerInputPipe()
        let serverOutput = Pipe()
        process.standardInput = serverInput
        process.standardOutput = serverOutput
        // Diagnostics are read only to recognise known startup failures. The
        // text is never shown, logged or stored.
        let serverErrors = Pipe()
        let startupFailure = StartupFailureObservation()
        serverErrors.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
            } else {
                startupFailure.read(data)
            }
        }
        process.standardError = serverErrors
        process.terminationHandler = { terminatedProcess in
            terminationObservation.record(
                status: terminatedProcess.terminationStatus,
                wasSignaled: terminatedProcess.terminationReason == .uncaughtSignal
            )
        }

        do {
            try process.run()
        } catch {
            throw HypervibeClientError.launchFailed
        }

        let transport = StdioTransport(
            input: FileDescriptor(
                rawValue: serverOutput.fileHandleForReading.fileDescriptor
            ),
            output: FileDescriptor(
                rawValue: serverInput.fileHandleForWriting.fileDescriptor
            )
        )
        let client = Client(
            name: "hypervibe-companion",
            version: clientVersion,
            title: "Hypervibe Companion",
            configuration: .strict
        )

        do {
            _ = try await withTimeout(
                after: handshakeTimeout,
                operationDescription: "starting the project MCP runtime"
            ) {
                try await client.connect(transport: transport)
            }
            let (tools, _) = try await withTimeout(
                after: handshakeTimeout,
                operationDescription: "loading the project MCP tools"
            ) {
                try await client.listTools()
            }
            let names = Set(tools.map(\.name))
            let missing = requiredTools.filter { !names.contains($0) }
            if !missing.isEmpty {
                throw HypervibeClientError.incompatibleTools(missing)
            }

            let result = try await operation(client)
            await stop(client: client, process: process, input: serverInput, output: serverOutput)
            return result
        } catch {
            let shouldReportProcessTermination =
                !(error is HypervibeClientError) || error.isHypervibeTimeout
            let earlyTermination = shouldReportProcessTermination
                ? await observedTermination(terminationObservation)
                : terminationObservation.value
            await stop(client: client, process: process, input: serverInput, output: serverOutput)
            if let earlyTermination, earlyTermination.status != 0,
                shouldReportProcessTermination {
                if earlyTermination.wasSignaled {
                    throw HypervibeClientError.processTerminated(earlyTermination.status)
                }
                if startupFailure.dataIsNewerThanRuntime {
                    throw HypervibeClientError.appOlderThanData
                }
                throw HypervibeClientError.processExited(earlyTermination.status)
            }
            throw error
        }
    }

    private func call(
        client: Client,
        tool: String,
        arguments: [String: Value]?,
        timeout: Duration? = nil
    ) async throws -> Data {
        try Task.checkCancellation()
        let request = CallTool.request(
            .init(name: tool, arguments: arguments)
        )
        let result = try await withTimeout(
            after: min(timeout ?? toolTimeout, toolTimeout),
            operationDescription: "waiting for \(tool)"
        ) {
            let context = try await client.send(request)
            return try await context.value
        }
        guard let structuredContent = result.structuredContent
            ?? result._meta?["hypervibeEnvelope"] else {
            throw HypervibeClientError.missingStructuredContent(tool)
        }
        return try encoder.encode(structuredContent)
    }

    private func stop(
        client: Client,
        process: Process,
        input: Pipe,
        output: Pipe
    ) async {
        try? input.fileHandleForWriting.close()
        if process.isRunning {
            process.terminate()
        }
        try? output.fileHandleForReading.close()
        await client.disconnect()
        process.waitUntilExit()
    }

    private func withTimeout<Value: Sendable>(
        after timeout: Duration,
        operationDescription: String,
        operation: @escaping @Sendable () async throws -> Value
    ) async throws -> Value {
        try await withCheckedThrowingContinuation { continuation in
            let race = TimeoutRace(continuation)
            let timeoutTask = Task {
                do {
                    try await Task.sleep(for: timeout)
                } catch {
                    return
                }
                _ = race.resolve(
                    .failure(HypervibeClientError.timedOut(operationDescription))
                )
            }
            Task {
                let result: Result<Value, Error>
                do {
                    result = .success(try await operation())
                } catch {
                    result = .failure(error)
                }
                if race.resolve(result) {
                    timeoutTask.cancel()
                }
            }
        }
    }

    private func observedTermination(
        _ observation: ProcessTerminationObservation
    ) async -> ChildTermination? {
        if let value = observation.value { return value }
        try? await Task.sleep(for: .milliseconds(100))
        return observation.value
    }
}

private struct ChildTermination: Sendable {
    let status: Int32
    let wasSignaled: Bool
}

/// Watches the server's diagnostics for the one startup failure the owner can
/// act on. Keeps a yes/no answer, not the text.
private final class StartupFailureObservation: @unchecked Sendable {
    private let lock = NSLock()
    private var tail = ""
    private var found = false

    var dataIsNewerThanRuntime: Bool {
        lock.lock()
        defer { lock.unlock() }
        return found
    }

    func read(_ data: Data) {
        lock.lock()
        defer { lock.unlock() }
        guard !found else { return }
        // Keep enough of the previous chunk to match a line split across reads.
        tail = String((tail + String(decoding: data, as: UTF8.self)).suffix(512))
        found = tail.contains("Local state uses schema")
    }
}

private final class ProcessTerminationObservation: @unchecked Sendable {
    private let lock = NSLock()
    private var storedValue: ChildTermination?

    var value: ChildTermination? {
        lock.lock()
        defer { lock.unlock() }
        return storedValue
    }

    func record(status: Int32, wasSignaled: Bool) {
        lock.lock()
        storedValue = ChildTermination(status: status, wasSignaled: wasSignaled)
        lock.unlock()
    }
}

private final class TimeoutRace<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Value, Error>?

    init(_ continuation: CheckedContinuation<Value, Error>) {
        self.continuation = continuation
    }

    @discardableResult
    func resolve(_ result: Result<Value, Error>) -> Bool {
        lock.lock()
        guard let continuation else {
            lock.unlock()
            return false
        }
        self.continuation = nil
        lock.unlock()
        continuation.resume(with: result)
        return true
    }
}

private extension Error {
    var isHypervibeTimeout: Bool {
        guard let error = self as? HypervibeClientError,
            case .timedOut = error else {
            return false
        }
        return true
    }
}
