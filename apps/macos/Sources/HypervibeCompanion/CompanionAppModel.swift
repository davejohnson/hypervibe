import AppKit
import Foundation
import HypervibeCompanionCore

enum CompanionUpdateState: Equatable {
    case idle
    case checking
    case upToDate(version: String)
    case available(CompanionRelease)
    case installing(version: String)
    case failed(String)

    var isBusy: Bool {
        switch self {
        case .checking, .installing:
            true
        default:
            false
        }
    }
}

@MainActor
final class CompanionAppModel: ObservableObject {
    @Published private(set) var projects: [CompanionProject] = []
    @Published private(set) var snapshots: [UUID: ProjectSnapshot] = [:]
    @Published private(set) var connections: [UUID: [ConnectionNeed]] = [:]
    /// Memory only, like connections: read fresh on each check.
    @Published private(set) var actionsUsage: [UUID: ActionsUsage] = [:]
    @Published private(set) var connectionCatalogs: [UUID: ConnectionCatalog] = [:]
    @Published private(set) var loadingConnectionCatalogIDs: Set<UUID> = []
    @Published private(set) var connectionCatalogErrors: [UUID: String] = [:]
    @Published var selectedProjectID: UUID? {
        didSet {
            // Reopen on the project last looked at.
            UserDefaults.standard.set(selectedProjectID?.uuidString, forKey: Self.selectedProjectKey)
        }
    }
    private static let selectedProjectKey = "selectedProjectID"
    /// The environment last looked at in each project, by project ID. Kept
    /// apart from the project record, which a refresh in flight rewrites.
    @Published var selectedEnvironments: [String: String] =
        UserDefaults.standard.dictionary(forKey: "selectedEnvironments") as? [String: String] ?? [:] {
        didSet { UserDefaults.standard.set(selectedEnvironments, forKey: "selectedEnvironments") }
    }
    @Published private(set) var refreshingProjectIDs: Set<UUID> = []
    @Published private(set) var refreshErrors: [UUID: String] = [:]
    @Published private(set) var loadError: String?
    @Published private(set) var mcpHostStatuses: [MCPHost: MCPHostConnectionStatus] = [:]
    @Published private(set) var mcpHostErrors: [MCPHost: String] = [:]
    @Published private(set) var updatingMCPHosts: Set<MCPHost> = []
    @Published private(set) var companionUpdateState: CompanionUpdateState = .idle

    private let registry = ProjectRegistryStore(
        fileURL: ProjectRegistryStore.defaultFileURL()
    )
    private let cache = SnapshotCache(
        fileURL: SnapshotCache.defaultFileURL()
    )
    private let mcpClient = HypervibeMCPClient(
        clientVersion: CompanionDistribution.currentVersion ?? "development"
    )
    private let mcpHostConfigurator = MCPHostConfigurator()
    private let releaseClient = GitHubReleaseClient()
    private let updateInstaller = CompanionUpdateInstaller()
    private var didLoad = false
    private var backgroundTask: Task<Void, Never>?
    private var lastRefreshAttempts: [UUID: Date] = [:]

    var selectedProject: CompanionProject? {
        guard let selectedProjectID else { return projects.first }
        return projects.first { $0.id == selectedProjectID }
    }

    var selectedSnapshot: ProjectSnapshot? {
        selectedProject.flatMap { snapshots[$0.id] }
    }

    /// nil until Hypervibe has answered for this project.
    var selectedConnections: [ConnectionNeed]? {
        selectedProject.flatMap { connections[$0.id] }
    }

    var selectedActionsUsage: ActionsUsage? {
        selectedProject.flatMap { actionsUsage[$0.id] }
    }

    /// Any environment in any project is drifted, blocked, or failed to refresh.
    var needsAttention: Bool {
        AggregateHealth.needsAttention(
            snapshots: Array(snapshots.values),
            hasRefreshFailure: loadError != nil || !refreshErrors.isEmpty
        )
    }

    func status(for project: CompanionProject) -> ProjectStatus {
        ProjectStatus.evaluate(
            snapshot: snapshots[project.id],
            refreshError: refreshErrors[project.id],
            isInitialized: project.readiness == .initialized
        )
    }

    /// Loads and checks every project at launch, then keeps checking in the
    /// background so the menu bar icon is right before the menu is opened.
    func start() {
        guard backgroundTask == nil else { return }
        backgroundTask = Task { [weak self] in
            await self?.loadIfNeeded()
            await self?.checkForCompanionUpdate()
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(60))
                guard let self else { return }
                guard CompanionPreferences.automaticChecksEnabled else { continue }
                await self.refreshProjects(
                    olderThan: TimeInterval(CompanionPreferences.checkIntervalMinutes * 60)
                )
            }
        }
    }

    /// Opening the menu should never show a status more than a couple of
    /// minutes old.
    func refreshSelectedProjectIfStale() async {
        guard didLoad, let projectID = selectedProject?.id else { return }
        await refreshProjects(olderThan: 120, only: projectID)
    }

    private func refreshProjects(olderThan age: TimeInterval, only: UUID? = nil) async {
        let cutoff = Date().addingTimeInterval(-age)
        for project in projects where only == nil || project.id == only {
            if let last = lastRefreshAttempts[project.id], last > cutoff { continue }
            await refresh(projectID: project.id)
        }
    }

    func loadIfNeeded() async {
        guard !didLoad else { return }
        didLoad = true

        do {
            projects = try await registry.load()
            if CompanionDistribution.isReadyForOnboarding {
                var updatedProjects = projects
                var didUpdateProjects = false
                for index in updatedProjects.indices {
                    if updatedProjects[index].hypervibeExecutablePath
                        != CompanionDistribution.launcherURL.path
                        || updatedProjects[index].hypervibeArguments != nil {
                        updatedProjects[index].hypervibeExecutablePath =
                            CompanionDistribution.launcherURL.path
                        updatedProjects[index].hypervibeArguments = nil
                        updatedProjects[index].updatedAt = Date()
                        didUpdateProjects = true
                    }
                }
                if didUpdateProjects {
                    try await registry.save(updatedProjects)
                    projects = updatedProjects
                }
            }
            let cachedSnapshots = try await cache.load()
            snapshots = Dictionary(
                uniqueKeysWithValues: cachedSnapshots.map {
                    ($0.projectID, $0.markingObservationsStale())
                }
            )
            if selectedProjectID == nil {
                let remembered = UserDefaults.standard.string(forKey: Self.selectedProjectKey)
                    .flatMap(UUID.init(uuidString:))
                selectedProjectID = projects.first { $0.id == remembered }?.id ?? projects.first?.id
            }
            loadError = nil
        } catch {
            projects = []
            snapshots = [:]
            loadError = "Could not load companion data."
            return
        }

        for project in projects {
            await refresh(projectID: project.id)
        }
        await refreshMCPHostStatuses()
    }

    func refreshSelectedProject() async {
        guard let projectID = selectedProject?.id else { return }
        await refresh(projectID: projectID)
    }

    func refresh(projectID: UUID) async {
        guard var project = projects.first(where: { $0.id == projectID }),
            !refreshingProjectIDs.contains(projectID) else {
            return
        }

        refreshingProjectIDs.insert(projectID)
        lastRefreshAttempts[projectID] = Date()
        defer { refreshingProjectIDs.remove(projectID) }

        do {
            if project.readiness == .initialized,
                !Self.hasRepositorySpec(project) {
                project.readiness = .uninitialized
                project.updatedAt = Date()
                projects = try await registry.upsert(project)
                snapshots.removeValue(forKey: projectID)
                connections.removeValue(forKey: projectID)
                try await cache.remove(projectID: projectID)
                refreshErrors.removeValue(forKey: projectID)
                return
            }
            if project.readiness != .initialized {
                project.readiness = try await mcpClient.probe(project: project)
                project.updatedAt = Date()
                projects = try await registry.upsert(project)
                if project.readiness == .uninitialized {
                    snapshots.removeValue(forKey: projectID)
                    connections.removeValue(forKey: projectID)
                    try await cache.remove(projectID: projectID)
                    refreshErrors.removeValue(forKey: projectID)
                    return
                }
            }
            let refresh = try await mcpClient.refresh(
                project: project,
                previous: snapshots[projectID]
            )
            project.displayName = refresh.snapshot.projectName
            project.readiness = .initialized
            project.updatedAt = Date()
            projects = try await registry.upsert(project)
            let notices = StatusChanges.notices(
                previous: snapshots[projectID],
                current: refresh.snapshot
            )
            snapshots[projectID] = refresh.snapshot
            connections[projectID] = refresh.connections
            actionsUsage[projectID] = refresh.actionsUsage
            try await cache.replace(refresh.snapshot)
            refreshErrors.removeValue(forKey: projectID)
            if CompanionPreferences.notificationsEnabled {
                await CompanionNotifier.post(notices)
            }
        } catch {
            refreshErrors[projectID] = userFacingMessage(for: error)
        }
    }

    func cloudAccounts() async throws -> CloudAccounts {
        try await mcpClient.cloudAccounts(launcher: CompanionDistribution.launcherURL)
    }

    func projectLogins(for id: UUID) async throws -> ProjectLogins {
        let project = try connectionProject(id: id)
        let logins = try await mcpClient.projectLogins(project: project)
        if let name = snapshots[id]?.projectName, name != logins.project {
            throw HypervibeClientError.malformedResponse("The project folder changed. Refresh the project before signing in.")
        }
        return logins
    }

    func signIn(for id: UUID, expected: ProjectLogins, provider: ProjectLogins.Provider) async throws -> String {
        let project = try connectionProject(id: id)
        // A browser round trip can take longer than a normal dashboard read.
        let client = HypervibeMCPClient(clientVersion: mcpClient.clientVersion, toolTimeout: .seconds(330))
        return try await client.signIn(project: project, expected: expected, provider: provider)
    }

    func loadConnectionCatalog(projectID: UUID) async {
        guard let project = projects.first(where: { $0.id == projectID }),
            !loadingConnectionCatalogIDs.contains(projectID) else {
            return
        }
        loadingConnectionCatalogIDs.insert(projectID)
        defer { loadingConnectionCatalogIDs.remove(projectID) }

        do {
            try await reloadConnectionCatalog(project: project)
            connectionCatalogErrors.removeValue(forKey: projectID)
        } catch {
            connectionCatalogErrors[projectID] = userFacingMessage(for: error)
        }
    }

    func describeConnection(
        projectID: UUID,
        provider: String,
        scope: String
    ) async throws -> ConnectionGuidance {
        let project = try connectionProject(id: projectID)
        return try await mcpClient.describeConnection(
            project: project,
            provider: provider,
            scope: scope
        )
    }

    func connectGitHub(projectID: UUID) async throws -> GitHubSignInStep {
        let project = try connectionProject(id: projectID)
        let result = try await mcpClient.connectGitHub(project: project, projectName: snapshots[projectID]?.projectName)
        if case .connected = result {
            await loadConnectionCatalog(projectID: projectID)
            await reloadConnectionNeeds(project: project)
        }
        return result
    }

    func addConnection(
        projectID: UUID,
        request: ConnectionRequest
    ) async throws -> ConnectionMutationResult {
        let project = try connectionProject(id: projectID)
        do {
            let result = try await mcpClient.addConnection(project: project, request: request)
            await refreshCatalogAfterSuccessfulMutation(result, project: project)
            return result
        } catch let mutationError {
            // hv_connections deliberately keeps a saved connection when verification
            // fails. Re-read the catalog so the failed row is immediately visible.
            do {
                try await reloadConnectionCatalog(project: project)
                connectionCatalogErrors.removeValue(forKey: projectID)
            } catch {
                if let clientError = mutationError as? HypervibeClientError,
                    case .tool(let code, _, let hint) = clientError,
                    code == "PROVIDER_ERROR",
                    hint?.localizedCaseInsensitiveContains("connection was saved") == true {
                    replaceLocalConnection(
                        projectID: projectID,
                        provider: request.provider,
                        scope: request.scope,
                        status: .failed,
                        lastVerifiedAt: nil
                    )
                }
            }
            throw mutationError
        }
    }

    func verifyConnection(
        projectID: UUID,
        provider: String,
        scope: String
    ) async throws -> ConnectionMutationResult {
        let project = try connectionProject(id: projectID)
        do {
            let result = try await mcpClient.verifyConnection(
                project: project,
                provider: provider,
                scope: scope
            )
            await refreshCatalogAfterSuccessfulMutation(result, project: project)
            return result
        } catch let mutationError {
            do {
                try await reloadConnectionCatalog(project: project)
                connectionCatalogErrors.removeValue(forKey: projectID)
            } catch {
                replaceLocalConnection(
                    projectID: projectID,
                    provider: provider,
                    scope: scope,
                    status: .failed,
                    lastVerifiedAt: nil
                )
            }
            throw mutationError
        }
    }

    func removeConnection(
        projectID: UUID,
        provider: String,
        scope: String
    ) async throws -> ConnectionMutationResult {
        let project = try connectionProject(id: projectID)
        let result = try await mcpClient.removeConnection(
            project: project,
            provider: provider,
            scope: scope
        )
        await refreshCatalogAfterSuccessfulMutation(result, project: project)
        return result
    }

    func hostingVariables(
        projectID: UUID,
        targets: [HostingVariableTarget]
    ) async throws -> HostingVariableInventory {
        let project = try connectionProject(id: projectID)
        return try await mcpClient.hostingVariables(
            project: project,
            targets: targets
        )
    }

    func prepareProductionDeployment(
        projectID: UUID,
        environmentName: String
    ) async throws -> ProductionDeploymentPreparation {
        let (project, environment) = try productionDeploymentContext(
            projectID: projectID,
            environmentName: environmentName
        )
        return try await mcpClient.prepareProductionDeployment(
            project: project,
            environment: environment
        )
    }

    func deployProduction(
        projectID: UUID,
        environmentName: String,
        preparation: ProductionDeploymentPreparation,
        definitionID: String?,
        commitSHA: String?
    ) async throws -> ProductionDeploymentResult {
        let (project, environment) = try productionDeploymentContext(
            projectID: projectID,
            environmentName: environmentName
        )
        let result = try await mcpClient.deployProduction(
            project: project,
            environment: environment,
            preparation: preparation,
            definitionID: definitionID,
            commitSHA: commitSHA
        )
        await refresh(projectID: projectID)
        return result
    }

    func addProject(
        _ draft: ProjectDraft,
        connectHosts: Set<MCPHost> = []
    ) async throws {
        let repositoryPath = draft.repositoryPath.trimmingCharacters(
            in: .whitespacesAndNewlines
        )
        let normalizedRepositoryPath = URL(fileURLWithPath: repositoryPath)
            .standardizedFileURL.path
        let existingProject = projects.first {
            URL(fileURLWithPath: $0.repositoryPath).standardizedFileURL.path
                == normalizedRepositoryPath
        }
        var project = CompanionProject(
            id: existingProject?.id ?? UUID(),
            displayName: draft.displayName.trimmingCharacters(
                in: .whitespacesAndNewlines
            ),
            repositoryPath: normalizedRepositoryPath,
            hypervibeExecutablePath: draft.executablePath.trimmingCharacters(
                in: .whitespacesAndNewlines
            ),
            hypervibeArguments: draft.arguments,
            hypervibeDataDirectory: draft.dataDirectory.nilIfBlank,
            enabledEnvironments: existingProject?.enabledEnvironments,
            scheduledRefreshEnabled: existingProject?.scheduledRefreshEnabled ?? false,
            refreshIntervalMinutes: existingProject?.refreshIntervalMinutes ?? 30,
            lastSelectedEnvironment: existingProject?.lastSelectedEnvironment,
            createdAt: existingProject?.createdAt ?? Date()
        )

        do {
            project.readiness = try await mcpClient.probe(project: project)
        } catch {
            throw ProjectSetupError.validation(userFacingMessage(for: error))
        }
        project.updatedAt = Date()
        projects = try await registry.upsert(project)
        selectedProjectID = project.id
        refreshErrors.removeValue(forKey: project.id)
        if project.readiness == .initialized {
            await refresh(projectID: project.id)
        }
        for host in connectHosts {
            do {
                try await mcpHostConfigurator.connect(
                    host,
                    projects: projects,
                    launcherURL: CompanionDistribution.launcherURL
                )
                mcpHostErrors.removeValue(forKey: host)
            } catch {
                mcpHostErrors[host] = userFacingMessage(for: error)
                throw ProjectSetupError.validation(userFacingMessage(for: error))
            }
        }
        await refreshMCPHostStatuses()
    }

    func removeProject(id: UUID) async {
        do {
            if let project = projects.first(where: { $0.id == id }) {
                for host in MCPHost.allCases {
                    try? await mcpHostConfigurator.disconnect(
                        host,
                        projects: [project],
                        launcherURL: CompanionDistribution.launcherURL
                    )
                }
            }
            projects = try await registry.remove(id: id)
            try await cache.remove(projectID: id)
            snapshots.removeValue(forKey: id)
            connections.removeValue(forKey: id)
            connectionCatalogs.removeValue(forKey: id)
            connectionCatalogErrors.removeValue(forKey: id)
            refreshErrors.removeValue(forKey: id)
            if selectedProjectID == id {
                selectedProjectID = projects.first?.id
            }
            await refreshMCPHostStatuses()
        } catch {
            loadError = "Could not remove the project from the companion."
        }
    }

    func refreshMCPHostStatuses(clearErrors: Bool = false) async {
        for host in MCPHost.allCases {
            do {
                mcpHostStatuses[host] = try await mcpHostConfigurator.status(
                    for: host,
                    projects: projects,
                    launcherURL: CompanionDistribution.launcherURL
                )
                if clearErrors {
                    mcpHostErrors.removeValue(forKey: host)
                }
            } catch {
                mcpHostErrors[host] = userFacingMessage(for: error)
            }
        }
    }

    func toggleMCPHost(_ host: MCPHost) async {
        guard !updatingMCPHosts.contains(host) else { return }
        guard CompanionDistribution.isReadyForOnboarding else {
            mcpHostErrors[host] = CompanionDistribution.onboardingGuidance
            return
        }
        updatingMCPHosts.insert(host)
        defer { updatingMCPHosts.remove(host) }

        do {
            if mcpHostStatuses[host]?.isFullyConnected == true {
                try await mcpHostConfigurator.disconnect(
                    host,
                    projects: projects,
                    launcherURL: CompanionDistribution.launcherURL
                )
            } else {
                try await mcpHostConfigurator.connect(
                    host,
                    projects: projects,
                    launcherURL: CompanionDistribution.launcherURL
                )
            }
            mcpHostErrors.removeValue(forKey: host)
            await refreshMCPHostStatuses(clearErrors: true)
        } catch {
            mcpHostErrors[host] = userFacingMessage(for: error)
            await refreshMCPHostStatuses()
        }
    }

    func updateMCPHostSkill(_ host: MCPHost) async {
        guard !updatingMCPHosts.contains(host) else { return }
        guard CompanionDistribution.isReadyForOnboarding else {
            mcpHostErrors[host] = CompanionDistribution.onboardingGuidance
            return
        }
        updatingMCPHosts.insert(host)
        defer { updatingMCPHosts.remove(host) }

        do {
            try await mcpHostConfigurator.updateSkill(
                for: host,
                launcherURL: CompanionDistribution.launcherURL
            )
            mcpHostErrors.removeValue(forKey: host)
            await refreshMCPHostStatuses()
        } catch {
            mcpHostErrors[host] = userFacingMessage(for: error)
            await refreshMCPHostStatuses()
        }
    }

    func checkForCompanionUpdate(force: Bool = false) async {
        guard !companionUpdateState.isBusy else { return }
        if !force, companionUpdateState != .idle {
            return
        }
        guard let currentVersion = CompanionDistribution.currentVersion else {
            companionUpdateState = .failed(
                "Version checks are available in the packaged Hypervibe app."
            )
            return
        }

        companionUpdateState = .checking
        do {
            if let release = try await releaseClient.latestUpdate(
                currentVersion: currentVersion
            ) {
                companionUpdateState = .available(release)
            } else {
                companionUpdateState = .upToDate(version: currentVersion)
            }
        } catch {
            companionUpdateState = .failed(userFacingMessage(for: error))
        }
    }

    func restartAndUpdateCompanion() async {
        guard case .available(let release) = companionUpdateState else { return }
        companionUpdateState = .installing(version: release.version)

        do {
            let prepared = try await updateInstaller.prepare(
                release: release,
                currentBundleURL: Bundle.main.bundleURL
            )
            try await updateInstaller.launchRestartHelper(
                prepared,
                processIdentifier: ProcessInfo.processInfo.processIdentifier
            )
            NSApplication.shared.terminate(nil)
        } catch {
            companionUpdateState = .failed(userFacingMessage(for: error))
        }
    }

    private func userFacingMessage(for error: Error) -> String {
        if let localized = error as? LocalizedError,
            let description = localized.errorDescription {
            return description
        }
        return "Hypervibe refresh failed."
    }

    private static func hasRepositorySpec(_ project: CompanionProject) -> Bool {
        FileManager.default.fileExists(
            atPath: URL(fileURLWithPath: project.repositoryPath)
                .standardizedFileURL
                .appendingPathComponent(".hypervibe/spec.json")
                .path
        )
    }

    func connectionMessage(for error: Error) -> String {
        userFacingMessage(for: error)
    }

    private func reloadConnectionCatalog(project: CompanionProject) async throws {
        let catalog = try await mcpClient.connectionCatalog(project: project)
        connectionCatalogs[project.id] = catalog
    }

    /// Adding or removing a credential can change what the project still needs.
    private func reloadConnectionNeeds(project: CompanionProject) async {
        guard let projectName = snapshots[project.id]?.projectName,
            let needs = try? await mcpClient.connectionNeeds(project: project, projectName: projectName) else {
            return
        }
        connections[project.id] = needs
    }

    private func refreshCatalogAfterSuccessfulMutation(
        _ result: ConnectionMutationResult,
        project: CompanionProject
    ) async {
        await reloadConnectionNeeds(project: project)
        do {
            try await reloadConnectionCatalog(project: project)
            connectionCatalogErrors.removeValue(forKey: project.id)
        } catch {
            if result.removed {
                removeLocalConnection(
                    projectID: project.id,
                    provider: result.provider,
                    scope: result.scope
                )
            } else {
                replaceLocalConnection(
                    projectID: project.id,
                    provider: result.provider,
                    scope: result.scope,
                    status: result.status,
                    lastVerifiedAt: result.status == .verified ? Date() : nil
                )
            }
            connectionCatalogErrors[project.id] =
                "The connection changed successfully, but Hypervibe could not refresh the list."
        }
    }

    private func replaceLocalConnection(
        projectID: UUID,
        provider: String,
        scope: String?,
        status: ConnectionStatus,
        lastVerifiedAt: Date?
    ) {
        let normalizedScope = normalizedConnectionScope(scope)
        var updated = connectionCatalogs[projectID]?.connections ?? []
        updated.removeAll {
            $0.provider == provider
                && $0.scope.caseInsensitiveCompare(normalizedScope) == .orderedSame
        }
        updated.append(
            ConnectionSummary(
                provider: provider,
                scope: normalizedScope,
                status: status,
                lastVerifiedAt: lastVerifiedAt
            )
        )
        updateLocalConnections(updated, projectID: projectID)
    }

    private func removeLocalConnection(
        projectID: UUID,
        provider: String,
        scope: String?
    ) {
        let normalizedScope = normalizedConnectionScope(scope)
        let updated = (connectionCatalogs[projectID]?.connections ?? []).filter {
            $0.provider != provider
                || $0.scope.caseInsensitiveCompare(normalizedScope) != .orderedSame
        }
        updateLocalConnections(updated, projectID: projectID)
    }

    private func updateLocalConnections(
        _ values: [ConnectionSummary],
        projectID: UUID
    ) {
        let updated = values.sorted {
            if $0.provider == $1.provider {
                return $0.scope.localizedCaseInsensitiveCompare($1.scope) == .orderedAscending
            }
            return $0.provider.localizedCaseInsensitiveCompare($1.provider) == .orderedAscending
        }
        if let catalog = connectionCatalogs[projectID] {
            connectionCatalogs[projectID] = ConnectionCatalog(
                connections: updated,
                providers: catalog.providers
            )
        }
    }

    private func normalizedConnectionScope(_ scope: String?) -> String {
        let value = scope?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return value.isEmpty ? "global" : value
    }

    private func connectionProject(id: UUID) throws -> CompanionProject {
        guard let project = projects.first(where: { $0.id == id }) else {
            throw ConnectionManagementError.projectUnavailable
        }
        return project
    }

    private func productionDeploymentContext(
        projectID: UUID,
        environmentName: String
    ) throws -> (CompanionProject, EnvironmentSnapshot) {
        guard let project = projects.first(where: { $0.id == projectID }),
            let environment = snapshots[projectID]?.environments.first(where: {
                $0.name == environmentName
            }) else {
            throw ProductionDeploymentContextError.unavailable
        }
        return (project, environment)
    }
}

private enum ConnectionManagementError: LocalizedError {
    case projectUnavailable

    var errorDescription: String? {
        "This project is no longer available in Hypervibe Companion."
    }
}

private enum ProductionDeploymentContextError: LocalizedError {
    case unavailable

    var errorDescription: String? {
        "Refresh the project before starting a production deployment."
    }
}

enum ProjectSetupError: LocalizedError {
    case validation(String)

    var errorDescription: String? {
        switch self {
        case .validation(let message):
            return message
        }
    }
}

private extension String {
    var nilIfBlank: String? {
        let value = trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? nil : value
    }
}
