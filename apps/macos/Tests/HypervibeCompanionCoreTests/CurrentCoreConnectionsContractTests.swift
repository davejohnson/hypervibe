import Foundation
import Testing
@testable import HypervibeCompanionCore

// The macOS contract check supplies the fixture entry point after building the current core.
@Suite(.enabled(if: ProcessInfo.processInfo.environment["HYPERVIBE_COMPANION_CONNECTION_FIXTURE"] != nil))
struct CurrentCoreConnectionsContractTests {
    @Test
    func checksAllCloudAccountsWithoutAProject() async throws {
        let fixture = try #require(ProcessInfo.processInfo.environment["HYPERVIBE_COMPANION_CONNECTION_FIXTURE"])
        let launcher = URL(fileURLWithPath: fixture).deletingLastPathComponent()
            .appendingPathComponent("companion-cloud-accounts.mjs")
        let client = HypervibeMCPClient(clientVersion: "integration-test")
        let accounts = try await client.cloudAccounts(launcher: launcher)
        #expect(accounts.aws == .signedIn(user: "alex", accountID: "123456789012"))
        #expect(accounts.azure == .signedIn(user: "alex@example.org", accountID: nil))
        #expect(accounts.gcp == .signedIn(user: "ci@example.iam.gserviceaccount.com", accountID: nil))
    }

    @Test(arguments: ["refresh", "catalog", "browser-github", "public-health"])
    func savedConnectionsFromTheCurrentServer(_ operation: String) async throws {
        let fixture = try #require(ProcessInfo.processInfo.environment["HYPERVIBE_COMPANION_CONNECTION_FIXTURE"])
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let repository = root.appendingPathComponent("repository")
        try FileManager.default.createDirectory(at: repository, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let project = CompanionProject(
            displayName: "companion-contract",
            repositoryPath: repository.path,
            hypervibeExecutablePath: "/usr/bin/env",
            hypervibeArguments: ["node", fixture, operation],
            hypervibeDataDirectory: root.appendingPathComponent("data").path,
            enabledEnvironments: operation == "public-health" ? ["staging"] : []
        )
        let client = HypervibeMCPClient(clientVersion: "integration-test")
        let saved = ConnectionSummary(provider: "github", scope: "example/companion-contract",
                                      status: .pending, lastVerifiedAt: nil)
        if operation == "public-health" {
            let updates = await MainActor.run { RefreshUpdates() }
            let refresh = try await client.refresh(project: project) { updates.snapshots.append($0) }
            let partials = await updates.snapshots.compactMap { $0.environments.first }
            #expect(partials.first?.observation == nil)
            #expect(partials.contains { $0.appCheck?.status == 200 && $0.observation == nil })
            #expect(partials.last?.observation != nil)
            let staging = try #require(refresh.snapshot.environments.first)
            #expect(staging.publicEndpointHealth?.map(\.service) == ["web"])
            #expect(staging.appURL?.absoluteString == "https://web.example.com")
            #expect(staging.publicEndpointHealth?.first?.status == 200)
            return
        }
        if operation == "refresh" {
            let refresh = try await client.refresh(project: project)
            #expect(refresh.snapshot.projectName == "companion-contract")
            // The dashboard gets what the project needs, each with its state on this Mac.
            #expect(refresh.connections.map(\.provider) == ["cloudrun", "github"])
            let cloudrun = try #require(refresh.connections.first { $0.provider == "cloudrun" })
            let github = try #require(refresh.connections.first { $0.provider == "github" })
            #expect(github.scope == saved.scope)
            #expect(github.status == .unverified)
            #expect(cloudrun.status == .missing)
            #expect(cloudrun.purposes == ["hosting"])
        } else if operation == "browser-github" {
            let result = try await client.connectGitHub(project: project, projectName: "companion-contract")
            guard case let .connected(login, _, access) = result else { Issue.record("Missing sign-in"); return }
            #expect(login == "octo")
            #expect(access?.state == .choose)
            #expect(access?.repository == "example/companion-contract")
        } else {
            let catalog = try await client.connectionCatalog(project: project)
            #expect(catalog.connections == [saved])
            #expect(catalog.providers.contains { $0.name == "cloudrun" })
            #expect(!catalog.providers.contains { $0.name == "railway" })
            // GitHub is a browser sign-in: the app offers guided setup, not a required token field.
            let github = try #require(catalog.providers.first { $0.name == "github" })
            #expect(github.credentialFields == nil)
            #expect(github.defaultScalarKey == nil)
            #expect(github.requiresAgentSetup)
            #expect(github.localSetup?.connectionAction == "connect")
            #expect(github.setupLinks.isEmpty)
        }
    }
}

@MainActor
private final class RefreshUpdates {
    var snapshots: [ProjectSnapshot] = []
}
