import SwiftUI
import HypervibeCompanionCore

struct GitHubSignInView: View {
    let supported: Bool
    let connect: () async throws -> GitHubSignInStep
    let back: () -> Void
    let close: () -> Void

    @State private var attempt = 0
    @State private var busy = false
    @State private var step: GitHubSignInStep?
    @State private var error: String?

    private var finished: Bool {
        guard case let .connected(_, _, access) = step else { return false }
        return access == nil || access?.state == .ready
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Button(action: back) { Image(systemName: "chevron.left") }.accessibilityLabel("Choose another provider")
                ProviderLogo(provider: "github", size: 38)
                Text("GitHub").font(.headline)
            }
            if !supported {
                Text("Update Hypervibe to sign in with GitHub from this Mac.")
            } else {
                GitHubSignInDetails(step: step)
            }
            if let error { Text(error).foregroundStyle(.red).textSelection(.enabled) }
            Spacer()
            HStack {
                if !finished { Button("Close", action: close) }
                Spacer()
                if busy {
                    ProgressView().controlSize(.small)
                    Text(step == nil ? "Contacting GitHub…" : "Waiting for GitHub…")
                } else if finished {
                    Button("Done", action: close).buttonStyle(.borderedProminent)
                } else if supported {
                    Button(step == nil ? "Sign in with GitHub" : "Check repository access") {
                        busy = true
                        error = nil
                        attempt += 1
                    }.buttonStyle(.borderedProminent)
                }
            }
        }
        .padding(16)
        .task(id: attempt) {
            guard attempt > 0 else { return }
            defer { busy = false }
            do {
                while !Task.isCancelled {
                    let next = try await connect()
                    try Task.checkCancellation()
                    step = next
                    guard case .waiting(_, _, let expires) = next else { return }
                    try await Task.sleep(for: .seconds(1))
                    if expires <= Date() {
                        step = nil
                        error = "This code expired. Sign in again for a new one."
                        return
                    }
                }
            } catch {
                guard !Task.isCancelled else { return }
                if case .waiting = step { step = nil }
                self.error = error.localizedDescription
            }
        }
    }
}

struct GitHubSignInDetails: View {
    let step: GitHubSignInStep?
    var body: some View {
        switch step {
        case nil:
            Text("Sign in on GitHub and choose the repositories Hypervibe can use from this Mac.")
        case .waiting(let code, let page, let expires):
            Text("Enter this code on GitHub and authorize Hypervibe.")
            Text(code).font(.title.monospaced()).textSelection(.enabled)
            Link("Open GitHub", destination: page)
            Text("This code expires at \(expires, style: .time).").font(.caption).foregroundStyle(.secondary)
        case .connected(let login, let repositories, let access):
            Label("Signed in as " + login, systemImage: "checkmark.circle")
            if let access {
                switch access.state {
                case .ready: Text("This sign-in can access " + access.repository + ".")
                case .choose: Text("Include " + access.repository + " on GitHub, then check access here.")
                case .unknown: Text("GitHub could not confirm access to " + access.repository + ". Try checking again.")
                }
            }
            Link("Choose repositories on GitHub", destination: repositories)
        }
    }
}
