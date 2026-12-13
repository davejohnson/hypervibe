import Foundation

public enum MCPHost: String, CaseIterable, Hashable, Identifiable, Sendable {
    case claudeDesktop
    case codex
    case antigravity

    public var id: String { rawValue }

    var skillClient: String? {
        switch self {
        case .antigravity: "agy"
        case .codex: "codex"
        case .claudeDesktop: nil
        }
    }

    public var displayName: String {
        switch self {
        case .claudeDesktop: "Claude Desktop"
        case .antigravity: "Antigravity"
        case .codex: "Codex / ChatGPT"
        }
    }
}

public struct MCPHostConnectionStatus: Equatable, Sendable {
    public let host: MCPHost
    public let connectedProjectCount: Int
    public let projectCount: Int
    public let configPath: String
    public let skill: MCPHostSkillStatus

    public var isFullyConnected: Bool {
        projectCount > 0 && connectedProjectCount == projectCount
    }

    public var isReady: Bool {
        isFullyConnected && (skill.state == .current || skill.state == .notSupported)
    }

    public init(
        host: MCPHost,
        connectedProjectCount: Int,
        projectCount: Int,
        configPath: String,
        skill: MCPHostSkillStatus = .init(state: .notSupported)
    ) {
        self.host = host
        self.connectedProjectCount = connectedProjectCount
        self.projectCount = projectCount
        self.configPath = configPath
        self.skill = skill
    }
}

public enum MCPHostConfigurationError: LocalizedError, Equatable {
    case noProjects
    case launcherUnavailable(String)
    case invalidProjectRoot(String)
    case invalidClaudeConfiguration(String)
    case invalidAntigravityConfiguration(String)
    case linkedAntigravityConfiguration(String)
    case conflictingAntigravityServer(String)
    case invalidCodexConfiguration(String)

    public var errorDescription: String? {
        switch self {
        case .noProjects:
            "Add at least one Hypervibe project before connecting an MCP client."
        case .launcherUnavailable(let path):
            "The bundled Hypervibe MCP launcher is unavailable at \(path). Install Hypervibe in Applications and try again."
        case .invalidProjectRoot(let path):
            "The project directory is unavailable: \(path)"
        case .invalidClaudeConfiguration(let path):
            "Claude Desktop’s MCP configuration is not valid JSON: \(path)"
        case .invalidAntigravityConfiguration(let path):
            "Check that \(path) contains a JSON object with unique keys and an mcpServers object."
        case .linkedAntigravityConfiguration(let path):
            "Antigravity’s settings are managed through a symbolic link at \(path). Configure Hypervibe through the tool that owns that file."
        case .conflictingAntigravityServer(let name):
            "Antigravity already has a different or disabled server named \(name). Review it in Antigravity’s MCP settings before connecting."
        case .invalidCodexConfiguration(let path):
            "Codex’s MCP configuration contains an incomplete Hypervibe-managed block: \(path)"
        }
    }
}

public actor MCPHostConfigurator {
    public let claudeConfigURL: URL
    public let antigravityConfigURL: URL
    public let codexConfigURL: URL

    private let fileManager: FileManager

    public func updateSkill(for host: MCPHost, launcherURL: URL) async throws {
        guard let client = host.skillClient else { return }
        try await MCPHostSkillManager(client: client).install(launcherURL: launcherURL)
    }

    public init(
        claudeConfigURL: URL = MCPHostConfigurator.defaultClaudeConfigURL(),
        codexConfigURL: URL = MCPHostConfigurator.defaultCodexConfigURL(),
        antigravityConfigURL: URL = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".gemini/config/mcp_config.json"),
        fileManager: FileManager = .default
    ) {
        self.claudeConfigURL = claudeConfigURL
        self.antigravityConfigURL = antigravityConfigURL
        self.codexConfigURL = codexConfigURL
        self.fileManager = fileManager
    }

    public static func defaultClaudeConfigURL(
        fileManager: FileManager = .default
    ) -> URL {
        fileManager.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Claude", isDirectory: true)
            .appendingPathComponent("claude_desktop_config.json")
    }

    public static func defaultCodexConfigURL(
        fileManager: FileManager = .default
    ) -> URL {
        fileManager.homeDirectoryForCurrentUser
            .appendingPathComponent(".codex", isDirectory: true)
            .appendingPathComponent("config.toml")
    }

    public func status(
        for host: MCPHost,
        projects: [CompanionProject],
        launcherURL: URL
    ) async throws -> MCPHostConnectionStatus {
        let connectedCount: Int
        switch host {
        case .claudeDesktop, .antigravity:
            let servers = try jsonRoot(for: host)["mcpServers"] as? [String: Any] ?? [:]
            connectedCount = projects.filter { project in
                guard let server = servers[Self.serverName(for: project, host: host)] as? [String: Any],
                    Self.matchesLauncher(server, project: project, launcherURL: launcherURL) else { return false }
                return host != .antigravity || Self.enabledLocalServer(server)
            }.count
        case .codex:
            let content = try codexContent()
            connectedCount = projects.filter { project in
                content.contains(Self.codexBlock(
                    for: project,
                    launcherURL: launcherURL
                ))
            }.count
        }

        let skill: MCPHostSkillStatus
        if let client = host.skillClient {
            skill = projects.isEmpty ? .init(state: .unavailable)
                : await MCPHostSkillManager(client: client).status(launcherURL: launcherURL)
        } else {
            skill = .init(state: .notSupported)
        }
        return MCPHostConnectionStatus(
            host: host,
            connectedProjectCount: connectedCount,
            projectCount: projects.count,
            configPath: configURL(for: host).path,
            skill: skill
        )
    }

    public func connect(
        _ host: MCPHost,
        projects: [CompanionProject],
        launcherURL: URL
    ) async throws {
        try validate(projects: projects, launcherURL: launcherURL)
        switch host {
        case .claudeDesktop, .antigravity:
            try connectJSON(host, projects: projects, launcherURL: launcherURL)
        case .codex:
            try connectCodex(projects: projects, launcherURL: launcherURL)
        }
        if let client = host.skillClient {
            let skill = await MCPHostSkillManager(client: client).status(launcherURL: launcherURL)
            if skill.needsUpdate {
                try await updateSkill(for: host, launcherURL: launcherURL)
            }
        }
    }

    public func disconnect(
        _ host: MCPHost,
        projects: [CompanionProject],
        launcherURL: URL = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/hypervibe-mcp")
    ) throws {
        switch host {
        case .claudeDesktop, .antigravity:
            try disconnectJSON(host, projects: projects, launcherURL: launcherURL)
        case .codex:
            try disconnectCodex(projects: projects)
        }
    }

    public static func serverName(for project: CompanionProject, host: MCPHost = .claudeDesktop) -> String {
        // Re-adding the same checkout keeps its project ID even when the user edits the display name.
        let name = host == .antigravity ? URL(fileURLWithPath: project.repositoryPath).lastPathComponent : project.displayName
        let slug = name
            .lowercased()
            .unicodeScalars
            .map { CharacterSet.alphanumerics.contains($0) ? Character(String($0)) : "_" }
            .reduce(into: "") { result, character in
                if character != "_" || result.last != "_" {
                    result.append(character)
                }
            }
            .trimmingCharacters(in: CharacterSet(charactersIn: "_"))
        let suffix = project.id.uuidString
            .replacingOccurrences(of: "-", with: "")
            .prefix(8)
            .lowercased()
        return "hypervibe_\(slug.isEmpty ? "project" : slug)_\(suffix)"
    }

    private func configURL(for host: MCPHost) -> URL {
        switch host {
        case .claudeDesktop: claudeConfigURL
        case .antigravity: antigravityConfigURL
        case .codex: codexConfigURL
        }
    }

    private func validate(
        projects: [CompanionProject],
        launcherURL: URL
    ) throws {
        guard !projects.isEmpty else {
            throw MCPHostConfigurationError.noProjects
        }
        guard launcherURL.path.hasPrefix("/"),
            fileManager.isExecutableFile(atPath: launcherURL.path) else {
            throw MCPHostConfigurationError.launcherUnavailable(launcherURL.path)
        }
        for project in projects {
            var isDirectory: ObjCBool = false
            guard project.repositoryPath.hasPrefix("/"),
                fileManager.fileExists(
                    atPath: project.repositoryPath,
                    isDirectory: &isDirectory
                ),
                isDirectory.boolValue else {
                throw MCPHostConfigurationError.invalidProjectRoot(
                    project.repositoryPath
                )
            }
        }
    }

    private func jsonRoot(for host: MCPHost) throws -> [String: Any] {
        let url = configURL(for: host)
        if host == .antigravity, (try? fileManager.destinationOfSymbolicLink(atPath: url.path)) != nil {
            throw MCPHostConfigurationError.linkedAntigravityConfiguration(url.path)
        }
        guard fileManager.fileExists(atPath: url.path) else { return [:] }
        let data = try Data(contentsOf: url)
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            root["mcpServers"] == nil || root["mcpServers"] is [String: Any] else {
            throw host == .antigravity ? MCPHostConfigurationError.invalidAntigravityConfiguration(url.path)
                : MCPHostConfigurationError.invalidClaudeConfiguration(url.path)
        }
        // Foundation silently collapses duplicate keys when decoding a dictionary.
        if host == .antigravity, !Self.hasUniqueJSONKeys(data) {
            throw MCPHostConfigurationError.invalidAntigravityConfiguration(url.path)
        }
        return root
    }

    private static func hasUniqueJSONKeys(_ data: Data) -> Bool {
        guard let text = String(data: data, encoding: .utf8) else { return false }
        var objects: [Set<String>] = []
        // The JSON parser already checked syntax. Consume complete quoted strings so braces
        // and colons inside values are ignored. A string followed by a colon is an object key.
        let token = #/("(?:\\.|[^"\\])*")(\s*:)?|[{}]/#
        for match in text.matches(of: token) {
            if match.0 == "{" { objects.append([]) }
            else if match.0 == "}" { guard objects.popLast() != nil else { return false } }
            else if match.2 != nil, let quoted = match.1 {
                guard let key = try? JSONDecoder().decode(String.self, from: Data(quoted.utf8)),
                    !objects.isEmpty, objects[objects.count - 1].insert(key).inserted else { return false }
            }
        }
        return objects.isEmpty
    }

    private static func matchesLauncher(_ entry: [String: Any], project: CompanionProject, launcherURL: URL) -> Bool {
        entry["command"] as? String == launcherURL.path && entry["args"] as? [String] == launcherArguments(for: project)
    }

    private static func isProjectRegistration(_ entry: [String: Any], project: CompanionProject, launcherURL: URL) -> Bool {
        // The server name binds the project ID. Connect owns its data-directory option,
        // while the bundled executable and checkout must still match.
        guard entry["command"] as? String == launcherURL.path, entry["serverUrl"] == nil, entry["url"] == nil,
            let args = entry["args"] as? [String], args.starts(with: ["--project-root", project.repositoryPath]) else { return false }
        return args.count == 2 || (args.count == 4 && args[2] == "--data-dir" && args[3].hasPrefix("/"))
    }

    private static func enabledLocalServer(_ entry: [String: Any]) -> Bool {
        entry["serverUrl"] == nil && entry["url"] == nil && (entry["disabled"] == nil || entry["disabled"] as? Bool == false)
    }

    private func connectJSON(_ host: MCPHost, projects: [CompanionProject], launcherURL: URL) throws {
        var root = try jsonRoot(for: host)
        var servers = root["mcpServers"] as? [String: Any] ?? [:]
        var changed = false
        for project in projects {
            let name = Self.serverName(for: project, host: host)
            if let existing = servers[name], host == .antigravity {
                guard var entry = existing as? [String: Any], Self.enabledLocalServer(entry),
                    Self.isProjectRegistration(entry, project: project, launcherURL: launcherURL) else {
                    throw MCPHostConfigurationError.conflictingAntigravityServer(name)
                }
                if !Self.matchesLauncher(entry, project: project, launcherURL: launcherURL) {
                    entry["args"] = Self.launcherArguments(for: project)
                    servers[name] = entry
                    changed = true
                }
                continue
            }
            servers[name] = ["command": launcherURL.path, "args": Self.launcherArguments(for: project)]
            changed = true
        }
        if changed {
            root["mcpServers"] = servers
            try writeJSON(root, to: configURL(for: host))
        }
    }

    private func disconnectJSON(_ host: MCPHost, projects: [CompanionProject], launcherURL: URL) throws {
        var root = try jsonRoot(for: host)
        var servers = root["mcpServers"] as? [String: Any] ?? [:]
        let originalCount = servers.count
        for project in projects {
            let name = Self.serverName(for: project, host: host)
            if host == .antigravity {
                guard let entry = servers[name] as? [String: Any],
                    Self.isProjectRegistration(entry, project: project, launcherURL: launcherURL) else { continue }
            }
            servers.removeValue(forKey: name)
        }
        guard servers.count != originalCount else { return }
        root["mcpServers"] = servers
        try writeJSON(root, to: configURL(for: host))
    }

    private func writeJSON(_ root: [String: Any], to url: URL) throws {
        let data = try JSONSerialization.data(
            withJSONObject: root,
            options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        )
        try write(data: data + Data("\n".utf8), to: url)
    }

    private func codexContent() throws -> String {
        guard fileManager.fileExists(atPath: codexConfigURL.path) else {
            return ""
        }
        let content = try String(contentsOf: codexConfigURL, encoding: .utf8)
        let beginPrefix = "# BEGIN HYPERVIBE COMPANION "
        let endPrefix = "# END HYPERVIBE COMPANION "
        var openIdentifier: String?
        for line in content.split(separator: "\n", omittingEmptySubsequences: false) {
            let value = String(line)
            if value.hasPrefix(beginPrefix) {
                guard openIdentifier == nil else {
                    throw MCPHostConfigurationError.invalidCodexConfiguration(
                        codexConfigURL.path
                    )
                }
                openIdentifier = String(value.dropFirst(beginPrefix.count))
            } else if value.hasPrefix(endPrefix) {
                let identifier = String(value.dropFirst(endPrefix.count))
                guard openIdentifier == identifier else {
                    throw MCPHostConfigurationError.invalidCodexConfiguration(
                        codexConfigURL.path
                    )
                }
                openIdentifier = nil
            }
        }
        guard openIdentifier == nil else {
            throw MCPHostConfigurationError.invalidCodexConfiguration(
                codexConfigURL.path
            )
        }
        return content
    }

    private func connectCodex(
        projects: [CompanionProject],
        launcherURL: URL
    ) throws {
        var content = try codexContent()
        for project in projects {
            content = Self.removingCodexBlock(for: project, from: content)
            if !content.isEmpty && !content.hasSuffix("\n") {
                content.append("\n")
            }
            if !content.isEmpty && !content.hasSuffix("\n\n") {
                content.append("\n")
            }
            content.append(Self.codexBlock(
                for: project,
                launcherURL: launcherURL
            ))
        }
        try write(data: Data(content.utf8), to: codexConfigURL)
    }

    private func disconnectCodex(projects: [CompanionProject]) throws {
        guard fileManager.fileExists(atPath: codexConfigURL.path) else { return }
        var content = try codexContent()
        for project in projects {
            content = Self.removingCodexBlock(for: project, from: content)
        }
        try write(data: Data(content.utf8), to: codexConfigURL)
    }

    private func write(data: Data, to url: URL) throws {
        let directory = url.deletingLastPathComponent()
        try fileManager.createDirectory(
            at: directory,
            withIntermediateDirectories: true
        )

        let existed = fileManager.fileExists(atPath: url.path)
        let permissions = existed
            ? try fileManager.attributesOfItem(atPath: url.path)[.posixPermissions]
            : nil
        if existed {
            let backupURL = url.appendingPathExtension("hypervibe-backup")
            if !fileManager.fileExists(atPath: backupURL.path) {
                try fileManager.copyItem(at: url, to: backupURL)
            }
        }

        try data.write(to: url, options: .atomic)
        try fileManager.setAttributes(
            [.posixPermissions: permissions ?? 0o600],
            ofItemAtPath: url.path
        )
    }

    private static func launcherArguments(
        for project: CompanionProject
    ) -> [String] {
        var arguments = ["--project-root", project.repositoryPath]
        if let dataDirectory = project.hypervibeDataDirectory,
            !dataDirectory.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            arguments.append(contentsOf: ["--data-dir", dataDirectory])
        }
        return arguments
    }

    private static func codexBlock(
        for project: CompanionProject,
        launcherURL: URL
    ) -> String {
        let identifier = project.id.uuidString.lowercased()
        let arguments = launcherArguments(for: project)
            .map(tomlString)
            .joined(separator: ", ")
        return """
        # BEGIN HYPERVIBE COMPANION \(identifier)
        [mcp_servers.\(tomlString(serverName(for: project)))]
        command = \(tomlString(launcherURL.path))
        args = [\(arguments)]
        enabled = true
        # END HYPERVIBE COMPANION \(identifier)
        """ + "\n"
    }

    private static func removingCodexBlock(
        for project: CompanionProject,
        from content: String
    ) -> String {
        let identifier = project.id.uuidString.lowercased()
        let begin = "# BEGIN HYPERVIBE COMPANION \(identifier)"
        let end = "# END HYPERVIBE COMPANION \(identifier)"
        guard let beginRange = content.range(of: begin),
            let endRange = content.range(
                of: end,
                range: beginRange.upperBound..<content.endIndex
            ) else {
            return content
        }

        var removalEnd = endRange.upperBound
        while removalEnd < content.endIndex,
            content[removalEnd] == "\n" {
            removalEnd = content.index(after: removalEnd)
        }
        var result = content
        result.removeSubrange(beginRange.lowerBound..<removalEnd)
        return result.trimmingCharacters(in: .newlines) + (result.isEmpty ? "" : "\n")
    }

    private static func tomlString(_ value: String) -> String {
        var result = "\""
        for scalar in value.unicodeScalars {
            switch scalar.value {
            case 0x08: result.append("\\b")
            case 0x09: result.append("\\t")
            case 0x0A: result.append("\\n")
            case 0x0C: result.append("\\f")
            case 0x0D: result.append("\\r")
            case 0x22: result.append("\\\"")
            case 0x5C: result.append("\\\\")
            case 0x00...0x1F, 0x7F:
                result.append(String(format: "\\u%04X", scalar.value))
            default:
                result.unicodeScalars.append(scalar)
            }
        }
        result.append("\"")
        return result
    }
}
