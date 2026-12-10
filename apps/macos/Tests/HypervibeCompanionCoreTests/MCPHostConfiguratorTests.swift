import Foundation
import Testing
@testable import HypervibeCompanionCore

@Suite
struct MCPHostConfiguratorTests {
    @Test
    func codexConnectInstallsBundledGuidanceWithoutASeparateRuntimeOrClient() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try await fixture.configurator.connect(
            .codex,
            projects: [fixture.project],
            launcherURL: fixture.launcherURL
        )
        #expect(FileManager.default.fileExists(atPath: fixture.skillInstalledURL.path))
        let calls = try String(contentsOf: fixture.skillCallsURL, encoding: .utf8)
        #expect(calls.contains("install codex --skill-only --check"))
        #expect(calls.contains("install codex --skill-only\n"))
    }

    @Test
    func checkingGuidanceDoesNotInstallItOrCreateMCPConfiguration() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let status = try await fixture.configurator.status(for: .codex, projects: [fixture.project], launcherURL: fixture.launcherURL)
        #expect(status.skill.state == .missing)
        #expect(status.skill.needsUpdate)
        #expect(!FileManager.default.fileExists(atPath: fixture.skillInstalledURL.path))
        #expect(!FileManager.default.fileExists(atPath: fixture.codexConfigURL.path))
        #expect(try String(contentsOf: fixture.skillCallsURL, encoding: .utf8) == "install codex --skill-only --check\n")
    }

    @Test
    func modifiedGuidanceIsPreservedWhileMCPStillConnects() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try fixture.setLauncher("printf '%s\\n' '{\"schema\":1,\"client\":\"codex\",\"state\":\"modified\",\"packageVersion\":\"0.1.43\"}'")
        try await fixture.configurator.connect(.codex, projects: [fixture.project], launcherURL: fixture.launcherURL)
        let status = try await fixture.configurator.status(for: .codex, projects: [fixture.project], launcherURL: fixture.launcherURL)
        #expect(status.isFullyConnected)
        #expect(!status.isReady)
        #expect(status.skill.state == .modified)
        #expect(!status.skill.needsUpdate)
        await #expect(throws: MCPHostSkillError.self) {
            try await fixture.configurator.updateSkill(for: .codex, launcherURL: fixture.launcherURL)
        }
        #expect(!FileManager.default.fileExists(atPath: fixture.skillInstalledURL.path))
    }

    @Test
    func installationFailureKeepsMCPAndReportsMissingGuidance() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try fixture.setLauncher("""
        if [ "$*" = 'install codex --skill-only --check' ]; then
          printf '%s\\n' '{"schema":1,"client":"codex","state":"missing","packageVersion":"0.1.43"}'
        else
          printf '%s' 'synthetic-private-credential' >&2
          exit 1
        fi
        """)
        await #expect(throws: MCPHostSkillError.self) {
            try await fixture.configurator.connect(.codex, projects: [fixture.project], launcherURL: fixture.launcherURL)
        }
        let status = try await fixture.configurator.status(for: .codex, projects: [fixture.project], launcherURL: fixture.launcherURL)
        #expect(status.isFullyConnected)
        #expect(status.skill.state == .missing)
        #expect(!status.isReady)
    }

    @Test
    func unknownLaunchersAndUnsafeReceiptsNeverClaimCurrentGuidance() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        for output in ["legacy launcher", "{\"schema\":1,\"client\":\"codex\",\"state\":\"current\",\"packageVersion\":\"synthetic-private-credential\"}"] {
            try fixture.setLauncher("printf '%s' '\(output)'")
            let status = await MCPHostSkillManager(client: "codex").status(launcherURL: fixture.launcherURL)
            #expect(status.state == .unavailable)
            #expect(status.packageVersion == nil)
        }
        try await fixture.configurator.connect(.codex, projects: [fixture.project], launcherURL: fixture.launcherURL)
        #expect(try await fixture.configurator.status(for: .codex, projects: [fixture.project], launcherURL: fixture.launcherURL).isFullyConnected)
    }

    @Test
    func guidanceProcessHasBoundedTimeAndOutput() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try fixture.setLauncher("exec /bin/sleep 5")
        let start = Date()
        #expect(await MCPHostSkillManager(client: "codex", timeoutSeconds: 0.05).status(launcherURL: fixture.launcherURL).state == .unavailable)
        #expect(Date().timeIntervalSince(start) < 2)
        try fixture.setLauncher("/usr/bin/head -c 16384 /dev/zero")
        #expect(await MCPHostSkillManager(client: "codex").status(launcherURL: fixture.launcherURL).state == .unavailable)
    }

    @Test
    func claudeDesktopAndEmptyProjectStatusDoNotRunSkillSetup() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        #expect(try await fixture.configurator.status(for: .claudeDesktop, projects: [fixture.project], launcherURL: fixture.launcherURL).skill.state == .notSupported)
        #expect(try await fixture.configurator.status(for: .codex, projects: [], launcherURL: fixture.launcherURL).skill.state == .unavailable)
        #expect(!FileManager.default.fileExists(atPath: fixture.skillCallsURL.path))
    }

    @Test
    func claudeConfigurationMergesBacksUpAndDisconnectsManagedProjects() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let initial: [String: Any] = [
            "theme": "dark",
            "mcpServers": [
                "existing": [
                    "command": "/usr/bin/existing",
                    "args": ["serve"],
                ],
            ],
        ]
        let initialData = try JSONSerialization.data(
            withJSONObject: initial,
            options: [.prettyPrinted, .sortedKeys]
        )
        try initialData.write(to: fixture.claudeConfigURL)

        try await fixture.configurator.connect(
            .claudeDesktop,
            projects: [fixture.project],
            launcherURL: fixture.launcherURL
        )

        let connected = try JSONSerialization.jsonObject(
            with: Data(contentsOf: fixture.claudeConfigURL)
        ) as? [String: Any]
        let servers = connected?["mcpServers"] as? [String: Any]
        let managed = servers?[MCPHostConfigurator.serverName(
            for: fixture.project
        )] as? [String: Any]
        #expect(connected?["theme"] as? String == "dark")
        #expect(servers?["existing"] != nil)
        #expect(managed?["command"] as? String == fixture.launcherURL.path)
        #expect(managed?["args"] as? [String] == [
            "--project-root", fixture.project.repositoryPath,
            "--data-dir", fixture.project.hypervibeDataDirectory!,
        ])
        #expect(FileManager.default.fileExists(
            atPath: fixture.claudeConfigURL
                .appendingPathExtension("hypervibe-backup").path
        ))

        let status = try await fixture.configurator.status(
            for: .claudeDesktop,
            projects: [fixture.project],
            launcherURL: fixture.launcherURL
        )
        #expect(status.isFullyConnected)

        try await fixture.configurator.disconnect(
            .claudeDesktop,
            projects: [fixture.project]
        )
        let disconnected = try JSONSerialization.jsonObject(
            with: Data(contentsOf: fixture.claudeConfigURL)
        ) as? [String: Any]
        let remainingServers = disconnected?["mcpServers"] as? [String: Any]
        #expect(remainingServers?["existing"] != nil)
        #expect(remainingServers?[MCPHostConfigurator.serverName(
            for: fixture.project
        )] == nil)
    }

    @Test
    func codexConfigurationUsesIdempotentManagedBlocksAndPreservesUserSettings() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let initial = """
        model = "gpt-5"

        [mcp_servers.existing]
        command = "/usr/bin/existing"
        """ + "\n"
        try Data(initial.utf8).write(to: fixture.codexConfigURL)

        for _ in 0..<2 {
            try await fixture.configurator.connect(
                .codex,
                projects: [fixture.project],
                launcherURL: fixture.launcherURL
            )
        }

        let connected = try String(
            contentsOf: fixture.codexConfigURL,
            encoding: .utf8
        )
        let identifier = fixture.project.id.uuidString.lowercased()
        #expect(connected.contains("model = \"gpt-5\""))
        #expect(connected.contains("[mcp_servers.existing]"))
        #expect(connected.contains(
            "[mcp_servers.\"\(MCPHostConfigurator.serverName(for: fixture.project))\"]"
        ))
        #expect(connected.contains("command = \"\(fixture.launcherURL.path)\""))
        #expect(connected.components(
            separatedBy: "# BEGIN HYPERVIBE COMPANION \(identifier)"
        ).count == 2)

        let status = try await fixture.configurator.status(
            for: .codex,
            projects: [fixture.project],
            launcherURL: fixture.launcherURL
        )
        #expect(status.isFullyConnected)

        try await fixture.configurator.disconnect(
            .codex,
            projects: [fixture.project]
        )
        let disconnected = try String(
            contentsOf: fixture.codexConfigURL,
            encoding: .utf8
        )
        #expect(disconnected.contains("model = \"gpt-5\""))
        #expect(disconnected.contains("[mcp_servers.existing]"))
        #expect(!disconnected.contains("HYPERVIBE COMPANION"))
    }

    @Test
    func malformedClaudeConfigurationIsPreserved() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let malformed = Data("{ not json".utf8)
        try malformed.write(to: fixture.claudeConfigURL)

        await #expect(throws: MCPHostConfigurationError.self) {
            try await fixture.configurator.connect(
                .claudeDesktop,
                projects: [fixture.project],
                launcherURL: fixture.launcherURL
            )
        }
        #expect(try Data(contentsOf: fixture.claudeConfigURL) == malformed)
    }

    @Test
    func mismatchedCodexMarkersArePreserved() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let malformed = Data("""
        # BEGIN HYPERVIBE COMPANION first
        [mcp_servers.broken]
        command = "/tmp/broken"
        # END HYPERVIBE COMPANION second
        """.utf8)
        try malformed.write(to: fixture.codexConfigURL)

        await #expect(throws: MCPHostConfigurationError.self) {
            try await fixture.configurator.connect(
                .codex,
                projects: [fixture.project],
                launcherURL: fixture.launcherURL
            )
        }
        #expect(try Data(contentsOf: fixture.codexConfigURL) == malformed)
    }

    fileprivate final class Fixture: @unchecked Sendable {
        let root: URL
        let launcherURL: URL
        let claudeConfigURL: URL
        let agyConfigURL: URL
        let codexConfigURL: URL
        let skillInstalledURL: URL
        let skillCallsURL: URL
        let project: CompanionProject
        let configurator: MCPHostConfigurator

        init() throws {
            let fileManager = FileManager.default
            root = fileManager.temporaryDirectory
                .appendingPathComponent("hypervibe-mcp-host-tests-\(UUID())")
            let repository = root.appendingPathComponent("repo", isDirectory: true)
            let dataDirectory = root.appendingPathComponent("data", isDirectory: true)
            launcherURL = root.appendingPathComponent("HypervibeMCPLauncher")
            skillInstalledURL = root.appendingPathComponent("skill-installed")
            skillCallsURL = root.appendingPathComponent("skill-calls")
            claudeConfigURL = root
                .appendingPathComponent("Claude", isDirectory: true)
                .appendingPathComponent("claude_desktop_config.json")
            agyConfigURL = root.appendingPathComponent(".gemini/config/mcp_config.json")
            codexConfigURL = root
                .appendingPathComponent("Codex", isDirectory: true)
                .appendingPathComponent("config.toml")
            try fileManager.createDirectory(at: repository, withIntermediateDirectories: true)
            try fileManager.createDirectory(at: dataDirectory, withIntermediateDirectories: true)
            try fileManager.createDirectory(
                at: claudeConfigURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try fileManager.createDirectory(
                at: codexConfigURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            let script = """
            #!/bin/sh
            printf '%s\\n' "$*" >> '\(skillCallsURL.path)'
            if [ "$*" = "install $2 --skill-only --check" ]; then
              if [ -f '\(skillInstalledURL.path)' ]; then state=current; else state=missing; fi
              printf '{"schema":1,"client":"%s","state":"%s","packageVersion":"0.1.43"}\\n' "$2" "$state"
            elif [ "$*" = "install $2 --skill-only" ]; then
              /usr/bin/touch '\(skillInstalledURL.path)'
            else
              exit 2
            fi
            """ + "\n"
            fileManager.createFile(atPath: launcherURL.path, contents: Data(script.utf8))
            try fileManager.setAttributes(
                [.posixPermissions: 0o755],
                ofItemAtPath: launcherURL.path
            )

            project = CompanionProject(
                id: UUID(uuidString: "11111111-2222-3333-4444-555555555555")!,
                displayName: "Invoice Express",
                repositoryPath: repository.path,
                hypervibeExecutablePath: launcherURL.path,
                hypervibeDataDirectory: dataDirectory.path
            )
            configurator = MCPHostConfigurator(
                claudeConfigURL: claudeConfigURL,
                codexConfigURL: codexConfigURL,
                antigravityConfigURL: agyConfigURL
            )
        }

        func remove() {
            try? FileManager.default.removeItem(at: root)
        }

        func setLauncher(_ body: String) throws {
            try Data(("#!/bin/sh\n" + body + "\n").utf8).write(to: launcherURL)
            try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: launcherURL.path)
        }
    }
}

@Suite
struct CurrentCoreAntigravityHostTests {
    private typealias Fixture = MCPHostConfiguratorTests.Fixture

    @Test
    func pickerConnectsProjectsAndInstallsGuidanceForTheSelectedClient() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let host = try #require(MCPHost.allCases.first { $0.displayName == "Antigravity" })
        let projects = [fixture.project]
        let statusBefore = try await fixture.configurator.status(for: host, projects: projects, launcherURL: fixture.launcherURL)
        #expect(!statusBefore.isFullyConnected && statusBefore.skill.state == .missing)
        #expect(!FileManager.default.fileExists(atPath: fixture.agyConfigURL.path))
        try FileManager.default.createDirectory(at: fixture.agyConfigURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let original = Data(#"{"mcpServers":{"other":{"command":"custom"}},"preferences":{"keep":true}}"#.utf8)
        try original.write(to: fixture.agyConfigURL)
        let name = MCPHostConfigurator.serverName(for: fixture.project, host: .antigravity)
        for _ in 0..<2 {
            try await fixture.configurator.connect(host, projects: projects, launcherURL: fixture.launcherURL)
        }
        let status = try await fixture.configurator.status(for: host, projects: projects, launcherURL: fixture.launcherURL)
        #expect(status.isReady && status.configPath == fixture.agyConfigURL.path)
        let calls = try String(contentsOf: fixture.skillCallsURL, encoding: .utf8)
        #expect(calls.components(separatedBy: "install agy --skill-only\n").count == 2)
        #expect(!calls.contains("codex"))
        #expect(try Data(contentsOf: fixture.agyConfigURL.appendingPathExtension("hypervibe-backup")) == original)
        func root() throws -> [String: Any] {
            try #require(JSONSerialization.jsonObject(with: Data(contentsOf: fixture.agyConfigURL)) as? [String: Any])
        }
        let servers = try #require(try root()["mcpServers"] as? [String: [String: Any]])
        #expect(servers[name]?["command"] as? String == fixture.launcherURL.path)
        #expect(servers[name]?["args"] as? [String] == ["--project-root", fixture.project.repositoryPath, "--data-dir", fixture.project.hypervibeDataDirectory!])
        try await fixture.configurator.disconnect(host, projects: projects, launcherURL: fixture.launcherURL)
        let after = try root()
        #expect(after["mcpServers"] as? [String: [String: String]] == ["other": ["command": "custom"]])
        #expect(after["preferences"] as? [String: Bool] == ["keep": true])
        #expect(FileManager.default.fileExists(atPath: fixture.skillInstalledURL.path))
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["HYPERVIBE_COMPANION_CONNECTION_FIXTURE"] != nil))
    func readsBothSkillsFromThePackagedInstaller() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let repo = URL(fileURLWithPath: #filePath + "/../../../../..").standardizedFileURL
        // The macOS contract job builds the current npm package before running this suite.
        let entry = repo.appendingPathComponent("dist/index.js")
        try FileManager.default.createSymbolicLink(at: fixture.root.appendingPathComponent("installer.js"), withDestinationURL: entry)
        try fixture.setLauncher("""
        cd "$(dirname "$0")" || exit 1
        export HOME="$PWD"
        exec /usr/bin/env node ./installer.js "$@"
        """)
        try await fixture.configurator.connect(.antigravity, projects: [fixture.project], launcherURL: fixture.launcherURL)
        #expect(try await fixture.configurator.status(for: .antigravity, projects: [fixture.project], launcherURL: fixture.launcherURL).isReady)
        for name in ["hypervibe", "hypervibe-architecture"] {
            let installed = fixture.root.appendingPathComponent(".gemini/config/skills/\(name)/SKILL.md")
            #expect(try Data(contentsOf: installed) == Data(contentsOf: repo.appendingPathComponent("skills/\(name)/SKILL.md")))
        }
        #expect(!FileManager.default.fileExists(atPath: fixture.codexConfigURL.path))
    }

    @Test(arguments: [false, true])
    func reconnectsAnEditedProjectWithoutLeavingASecondRegistration(rename: Bool) async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        var project = fixture.project
        try await fixture.configurator.connect(.antigravity, projects: [project], launcherURL: fixture.launcherURL)
        if rename { project.displayName = "New display name" }
        project.hypervibeDataDirectory = fixture.root.appendingPathComponent("new-data").path
        try await fixture.configurator.connect(.antigravity, projects: [project], launcherURL: fixture.launcherURL)
        #expect(try await fixture.configurator.status(for: .antigravity, projects: [project], launcherURL: fixture.launcherURL).isReady)
        try await fixture.configurator.disconnect(.antigravity, projects: [project], launcherURL: fixture.launcherURL)
        let data = try Data(contentsOf: fixture.agyConfigURL)
        let root = try #require(JSONSerialization.jsonObject(with: data) as? [String: [String: Any]])
        #expect(root["mcpServers"]?.isEmpty == true)
    }

    @Test
    func preservesSymlinkedAndAmbiguousAntigravityConfiguration() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let fm = FileManager.default
        let url = fixture.agyConfigURL
        try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let target = fixture.root.appendingPathComponent("managed.json")
        let original = Data(#"{"mcpServers":{"other":{"command":"test"}}}"#.utf8)
        try original.write(to: target)
        try fm.createSymbolicLink(at: url, withDestinationURL: target)
        await #expect(throws: MCPHostConfigurationError.self) {
            try await fixture.configurator.connect(.antigravity, projects: [fixture.project], launcherURL: fixture.launcherURL)
        }
        #expect(try url.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink == true)
        #expect(try Data(contentsOf: target) == original)
        try fm.removeItem(at: url)
        let duplicates = Data(#"{"mcpServers":{"first":{}},"mcp\u0053ervers":{"second":{}}}"#.utf8)
        try duplicates.write(to: url)
        await #expect(throws: MCPHostConfigurationError.self) {
            try await fixture.configurator.connect(.antigravity, projects: [fixture.project], launcherURL: fixture.launcherURL)
        }
        #expect(try Data(contentsOf: url) == duplicates)
    }

    @Test
    func preservesConflictingAndDisabledServerAndInvalidConfig() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let projects = [fixture.project]
        let name = MCPHostConfigurator.serverName(for: fixture.project, host: .antigravity)
        try FileManager.default.createDirectory(at: fixture.agyConfigURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let disabled: [String: Any] = ["command": fixture.launcherURL.path, "args": ["--project-root", fixture.project.repositoryPath, "--data-dir", fixture.project.hypervibeDataDirectory!], "disabled": true]
        let foreignArguments: [String: Any] = ["command": fixture.launcherURL.path, "args": ["--project-root", fixture.project.repositoryPath, "--custom"]]
        for entry in [disabled, ["command": "custom"], foreignArguments] {
            let data = try JSONSerialization.data(withJSONObject: ["mcpServers": [name: entry]])
            try data.write(to: fixture.agyConfigURL)
            #expect(try await !fixture.configurator.status(for: .antigravity, projects: projects, launcherURL: fixture.launcherURL).isFullyConnected)
            await #expect(throws: MCPHostConfigurationError.self) {
                try await fixture.configurator.connect(.antigravity, projects: projects, launcherURL: fixture.launcherURL)
            }
            #expect(try Data(contentsOf: fixture.agyConfigURL) == data)
            if entry["disabled"] == nil {
                try await fixture.configurator.disconnect(.antigravity, projects: projects, launcherURL: fixture.launcherURL)
                #expect(try Data(contentsOf: fixture.agyConfigURL) == data)
            }
        }
        let malformed = Data(#"{"mcpServers":[]}"#.utf8)
        try malformed.write(to: fixture.agyConfigURL)
        await #expect(throws: MCPHostConfigurationError.self) {
            try await fixture.configurator.connect(.antigravity, projects: projects, launcherURL: fixture.launcherURL)
        }
        #expect(try Data(contentsOf: fixture.agyConfigURL) == malformed)
        #expect(!FileManager.default.fileExists(atPath: fixture.skillInstalledURL.path))
    }
}
