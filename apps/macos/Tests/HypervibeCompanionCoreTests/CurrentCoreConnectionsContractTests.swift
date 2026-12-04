import Foundation
import Testing
@testable import HypervibeCompanionCore

// The macOS contract check supplies the fixture entry point after building the current core.
@Suite(.enabled(if: ProcessInfo.processInfo.environment["HYPERVIBE_COMPANION_CONNECTION_FIXTURE"] != nil))
struct CurrentCoreConnectionsContractTests {
    @Test(arguments: ["refresh", "catalog"])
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
            hypervibeArguments: ["node", fixture],
            hypervibeDataDirectory: root.appendingPathComponent("data").path,
            enabledEnvironments: []
        )
        let client = HypervibeMCPClient(clientVersion: "integration-test")
        let saved = ConnectionSummary(provider: "github", scope: "example/companion-contract",
                                      status: .pending, lastVerifiedAt: nil)
        if operation == "refresh" {
            let refresh = try await client.refresh(project: project)
            #expect(refresh.snapshot.projectName == "companion-contract")
            // The dashboard gets what the project needs, each with its state on this Mac.
            #expect(refresh.connections.map(\.provider) == ["github", "railway"])
            #expect(refresh.connections.first?.scope == saved.scope)
            #expect(refresh.connections.first?.status == .unverified)
            #expect(refresh.connections.last?.status == .missing)
            #expect(refresh.connections.last?.purposes == ["hosting"])
        } else {
            let catalog = try await client.connectionCatalog(project: project)
            #expect(catalog.connections == [saved])
            #expect(catalog.providers.contains { $0.name == "railway" })
            // GitHub is a browser sign-in: the app offers guided setup, not a required token field.
            let github = try #require(catalog.providers.first { $0.name == "github" })
            #expect(github.requiresAgentSetup)
            #expect(github.localSetup?.connectionAction == "connect")
            #expect(github.setupLinks.isEmpty)
        }
    }
}
