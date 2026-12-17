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
    @Published private(set) var activity: [UUID: ProjectActivity] = [:]
    @Published private(set) var connectionCatalogs: [UUID: ConnectionCatalog] = [:]
    @Published private(set) var loadingConnectionCatalogIDs: Set<UUID> = []
    @Published private(set) var connectionCatalogErrors: [UUID: String] = [:]
    @Published var selectedProjectID: UUID? {
        didSet {
            guard oldValue != selectedProjectID else { return }
            if let oldValue, selectedEnvironments.removeValue(forKey: oldValue) != nil {
                invalidateRefresh(oldValue)
            }
            // Reopen on the project last looked at.
            UserDefaults.standard.set(selectedProjectID?.uuidString, forKey: Self.selectedProjectKey)
        }
    }
    private static let selectedProjectKey = "selectedProjectID"
    @Published private var selectedEnvironments: [UUID: String] = [:]
    @Published private var refreshTasks: [UUID: Task<Void, Never>] = [:]
    @Published private var progress: [UUID: ProjectSnapshot] = [:]
    var refreshingProjectIDs: Set<UUID> { Set(refreshTasks.keys) }
    @Published private(set) var refreshErrors: [UUID: String] = [:]
    @Published private(set) var loadError: String?
    /// The Mac's own cloud sign-ins, independent of any project's credentials.
    @Published private(set) var cloudAccounts: CloudAccounts?
    @Published private(set) var signIns: [UUID: ProjectSignIns] = [:]
    /// The cloud a project is signing in to or out of right now, so its button cannot be pressed twice.
    @Published private(set) var signInWork: [UUID: String] = [:]
    @Published private(set) var signInErrors: [UUID: String] = [:]
    private var cloudAccountsCheckedAt: Date?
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

    func actionsUsage(for project: CompanionProject) async throws -> ActionsUsage {
        try await mcpClient.actionsUsage(project: project, projectName: project.displayName)
    }

    func snapshot(for id: UUID) -> ProjectSnapshot? {
        progress[id] ?? snapshots[id]
    }

    func environment(for id: UUID) -> EnvironmentSnapshot? {
        snapshot(for: id)?.selectedEnvironment(selectedEnvironments[id])
    }

    func selectEnvironment(_ key: String, for id: UUID) {
        guard let snapshot = snapshot(for: id), snapshot.selectedEnvironment(key) != nil,
            environment(for: id)?.releaseKey != key else { return }
        invalidateRefresh(id)
        selectedEnvironments[id] = key == snapshot.selectedEnvironment()?.releaseKey ? nil : key
        Task { await refresh(projectID: id) }
    }

    private func invalidateRefresh(_ id: UUID) {
        refreshTasks.removeValue(forKey: id)?.cancel()
        progress[id] = nil
        lastRefreshAttempts[id] = nil
        activity[id] = nil
        refreshErrors[id] = nil
    }

    var needsAttention: Bool {
        AggregateHealth.needsAttention(
            snapshots: projects.compactMap { focusedSnapshot(for: $0) },
            hasRefreshFailure: loadError != nil || !refreshErrors.isEmpty,
            activity: activity
        )
    }

    private func focusedSnapshot(for project: CompanionProject) -> ProjectSnapshot? {
        snapshot(for: project.id).map { snapshot in
            ProjectSnapshot(projectID: project.id, projectName: snapshot.projectName,
                generatedAt: snapshot.generatedAt, environments: [environment(for: project.id)].compactMap { $0 },
                recentRuns: [], github: snapshot.github)
        }
    }

    func status(for project: CompanionProject) -> ProjectStatus {
        ProjectStatus.evaluate(
            snapshot: focusedSnapshot(for: project),
            refreshError: refreshErrors[project.id],
            isInitialized: project.readiness == .initialized,
            tests: activity[project.id]?.tests
        )
    }

    /// Start with the visible project. Other projects follow the background schedule.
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

    /// Opening the menu or switching projects uses the same freshness window.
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

        await refreshSelectedProject()
        await refreshMCPHostStatuses()
    }

    func refreshSelectedProject() async {
        guard let projectID = selectedProject?.id else { return }
        await refresh(projectID: projectID)
    }

    func refresh(projectID: UUID) async {
        guard refreshTasks[projectID] == nil else { return }
        let task = Task { await checkProject(projectID) }
        refreshTasks[projectID] = task
        await task.value
        // A cancelled check no longer owns this project's progress or task slot.
        guard !task.isCancelled else { return }
        progress[projectID] = nil
        refreshTasks[projectID] = nil
    }

    private func checkProject(_ projectID: UUID) async {
        guard !Task.isCancelled, var project = projects.first(where: { $0.id == projectID }) else { return }
        lastRefreshAttempts[projectID] = Date()
        do {
            if project.readiness == .initialized,
                !Self.hasRepositorySpec(project) {
                project.readiness = .uninitialized
                project.updatedAt = Date()
                projects = try await registry.upsert(project)
                snapshots.removeValue(forKey: projectID)
                connections.removeValue(forKey: projectID)
                activity.removeValue(forKey: projectID)
                try await cache.remove(projectID: projectID)
                refreshErrors.removeValue(forKey: projectID)
                return
            }
            if project.readiness != .initialized {
                project.readiness = try await mcpClient.probe(project: project)
                try Task.checkCancellation()
                project.updatedAt = Date()
                projects = try await registry.upsert(project)
                if project.readiness == .uninitialized {
                    snapshots.removeValue(forKey: projectID)
                    connections.removeValue(forKey: projectID)
                    activity.removeValue(forKey: projectID)
                    try await cache.remove(projectID: projectID)
                    refreshErrors.removeValue(forKey: projectID)
                    return
                }
            }
            let previous = snapshots[projectID]
            let refresh = try await mcpClient.refresh(
                project: project, previous: previous, environmentKey: selectedEnvironments[projectID]
            ) { [weak self] partial in
                guard let self, !Task.isCancelled else { return }
                let target = partial.selectedEnvironment(self.selectedEnvironments[projectID])
                let displayed = self.environment(for: projectID)
                if target?.releaseKey != displayed?.releaseKey || target?.specRevision != displayed?.specRevision {
                    self.activity[projectID] = nil
                    self.connections[projectID] = nil
                } else if target?.publicEndpointHealth == nil, previous != nil {
                    return
                }
                self.progress[projectID] = partial
                self.refreshErrors[projectID] = nil
            }
            try Task.checkCancellation()
            project.displayName = refresh.snapshot.projectName
            project.readiness = .initialized
            project.updatedAt = Date()
            projects = try await registry.upsert(project)
            try Task.checkCancellation()
            let notices = StatusChanges.notices(
                previous: previous,
                current: refresh.snapshot
            )
            snapshots[projectID] = refresh.snapshot
            connections[projectID] = refresh.connectionsChecked ? refresh.connections : nil
            signIns[projectID] = refresh.signIns
            activity[projectID] = refresh.activity
            try await cache.replace(refresh.snapshot)
            try Task.checkCancellation()
            refreshErrors.removeValue(forKey: projectID)
            if CompanionPreferences.notificationsEnabled {
                await CompanionNotifier.post(notices)
            }
        } catch {
            guard !Task.isCancelled else { return }
            activity.removeValue(forKey: projectID)
            connections.removeValue(forKey: projectID)
            refreshErrors[projectID] = userFacingMessage(for: error)
        }
    }

    /// Opens the cloud's sign-in page for the project's account, then reads the project again.
    func signIn(projectID: UUID, provider: String) async {
        await changeSignIn(projectID: projectID, provider: provider) { client, project, name in
            try await client.signIn(project: project, projectName: name, provider: provider)
        }
    }

    func signOut(projectID: UUID, provider: String) async {
        await changeSignIn(projectID: projectID, provider: provider) { client, project, name in
            try await client.signOut(project: project, projectName: name, provider: provider)
        }
    }

    private func changeSignIn(
        projectID: UUID, provider: String,
        _ change: (HypervibeMCPClient, CompanionProject, String) async throws -> Void
    ) async {
        guard signInWork[projectID] == nil, let name = snapshots[projectID]?.projectName else { return }
        signInWork[projectID] = provider
        signInErrors[projectID] = nil
        do {
            try await change(mcpClient, try connectionProject(id: projectID), name)
        } catch {
            signInErrors[projectID] = userFacingMessage(for: error)
        }
        signInWork[projectID] = nil
        await refresh(projectID: projectID)
    }

    func refreshCloudAccounts(force: Bool = false) async {
        if !force, let checked = cloudAccountsCheckedAt, checked > Date().addingTimeInterval(-300) { return }
        cloudAccountsCheckedAt = Date()
        do {
            cloudAccounts = try await mcpClient.cloudAccounts(launcher: CompanionDistribution.launcherURL)
        } catch {
            // The row falls back to the project's own access state.
            cloudAccounts = nil
            NSLog("Could not read the cloud sign-ins on this Mac.")
        }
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
            invalidateRefresh(id)
            selectedEnvironments[id] = nil
            projects = try await registry.remove(id: id)
            try await cache.remove(projectID: id)
            snapshots.removeValue(forKey: id)
            connections.removeValue(forKey: id)
            activity.removeValue(forKey: id)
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
