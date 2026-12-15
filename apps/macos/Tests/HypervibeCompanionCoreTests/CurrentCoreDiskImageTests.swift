import Foundation
import Testing

// The current-core job builds the server and installs its dependencies before Swift tests.
@Suite(.enabled(if: ProcessInfo.processInfo.environment["HYPERVIBE_COMPANION_CONNECTION_FIXTURE"] != nil))
struct CurrentCoreDiskImageTests {
    @Test
    func packagedRuntimeLoadsAndShrinksTheDownload() throws {
        let fixture = try #require(ProcessInfo.processInfo.environment["HYPERVIBE_COMPANION_CONNECTION_FIXTURE"])
        let script = URL(fileURLWithPath: fixture).deletingLastPathComponent().appendingPathComponent("companion-image.mjs")
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["node", script.path]
        try process.run()
        process.waitUntilExit()
        #expect(process.terminationStatus == 0)
    }
}
