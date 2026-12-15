import HypervibeCompanionCore
import SwiftUI

struct ProjectAccountsView: View {
    let project: CompanionProject
    @ObservedObject var model: CompanionAppModel
    @Environment(\.openWindow) private var openWindow
    @State private var accounts: ProjectLogins?
    @State private var defaults: CloudAccounts?
    @State private var refreshID = UUID()
    @State private var loading = true
    @State private var pending: ProjectLogins.Provider?
    @State private var message: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text(accounts?.project ?? project.displayName).font(.title2.bold())
                Spacer()
                Button("Refresh", systemImage: "arrow.clockwise") {
                    message = nil
                    refreshID = UUID()
                }
                .keyboardShortcut("r")
                .disabled(loading || pending != nil)
            }
            Text("Your accounts for this project").font(.headline)
            if let accounts {
                ForEach(ProjectLogins.Provider.allCases, id: \.self) { provider in
                    row(provider, accounts[provider])
                    Divider()
                }
            } else if loading {
                ProgressView("Checking accounts…").frame(maxWidth: .infinity, minHeight: 150)
            } else {
                Label("Couldn’t read this project’s accounts. Check the project folder and refresh.",
                      systemImage: "exclamationmark.triangle")
            }
            if let message {
                Text(message).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            }
            Text("Sign in through your browser. Chats for this project on this Mac can reuse encrypted access until it expires. Deployments can use a separate service account or role.")
                .font(.callout).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                Button("Mac defaults…") { openWindow(id: "cloud-accounts", value: "local") }
                Spacer()
                Button("Deployment connections…") {
                    openWindow(id: "connections", value: ConnectionWindowRoute(projectID: project.id, provider: nil))
                }
            }
        }
        .padding(20)
        .frame(width: 520)
        .background(WindowFocusBridge())
        .task(id: refreshID) {
            loading = true
            defaults = nil
            do {
                let value = try await model.projectLogins(for: project.id)
                try Task.checkCancellation()
                accounts = value
                loading = false
                if ProjectLogins.Provider.allCases.contains(where: { value[$0].status == .default }) {
                    do {
                        let checked = try await model.cloudAccounts()
                        try Task.checkCancellation()
                        defaults = checked
                    } catch {
                        if !Task.isCancelled { defaults = nil }
                    }
                }
            } catch {
                guard !Task.isCancelled else { return }
                accounts = nil
                loading = false
                if let clientError = error as? HypervibeClientError, clientError == .appOlderThanData {
                    message = clientError.errorDescription
                }
            }
        }
        .task(id: pending) {
            guard let provider = pending, let accounts else { return }
            do {
                let user = try await model.signIn(for: project.id, expected: accounts, provider: provider)
                try Task.checkCancellation()
                message = "Selected \(user) for \(accounts.project)."
            } catch {
                guard !Task.isCancelled else { return }
                message = signInMessage(for: error)
            }
            loading = true
            pending = nil
            refreshID = UUID()
        }
    }

    private func signInMessage(for error: Error) -> String {
        switch error {
        case HypervibeClientError.tool(_, let message, _) where message.contains("Google Cloud CLI"):
            return "Google sign-in requires the Google Cloud CLI with this build. Install it and try again."
        case HypervibeClientError.tool(_, let message, _) where message.contains("timed out"):
            fallthrough
        case HypervibeClientError.timedOut:
            return "Sign-in timed out. Close the old browser tab and try again."
        case HypervibeClientError.invalidExecutable, HypervibeClientError.appOlderThanData:
            return "Check that the project uses an up-to-date Hypervibe installation."
        case HypervibeClientError.malformedResponse:
            return "Couldn’t confirm the project and account. Refresh before trying again."
        default:
            return "Couldn’t confirm sign-in. Check the current account and try again."
        }
    }

    private func row(_ provider: ProjectLogins.Provider, _ login: ProjectLogins.Login) -> some View {
        let name = ProviderLogo.displayName(for: provider.rawValue)
        return HStack(spacing: 12) {
            ProviderLogo(provider: provider.rawValue, size: 32).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(name).font(.headline)
                Text(verbatim: detail(provider, login))
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer()
            if pending == provider {
                ProgressView().controlSize(.small)
                Button("Cancel") {
                    loading = true
                    pending = nil
                    message = "Sign-in stopped. Check your current account before retrying."
                    refreshID = UUID()
                }
            } else {
                let action = login.status == .signedIn ? "Switch account…" :
                    login.status == .selected ? "Sign in again…" : "Sign in…"
                Button(action) {
                    message = "Continue in your browser to sign in to \(name)."
                    pending = provider
                }
                .disabled(loading || pending != nil)
                .accessibilityLabel("\(action) \(name)")
            }
        }
    }

    private func detail(_ provider: ProjectLogins.Provider, _ login: ProjectLogins.Login) -> String {
        switch login.status {
        case .unavailable: return "Couldn’t read the saved account"
        case .selected: return login.account ?? "Account selected on this Mac"
        case .signedIn: return login.account ?? "Signed in"
        case .default:
            let account: CloudAccounts.Account? = switch provider {
            case .cloudrun: defaults?.gcp
            case .aws: defaults?.aws
            case .azure: defaults?.azure
            }
            switch account {
            case let .signedIn(user, _): return "\(user) · Mac default"
            case .notSignedIn: return "No default sign-in"
            case .unknown, nil: return "Mac default not verified"
            }
        }
    }
}

struct CloudAccountsView: View {
    let load: () async throws -> CloudAccounts

    private enum LoadState {
        case checking
        case loaded(CloudAccounts, Date)
        case failed(String)
    }

    @State private var state = LoadState.checking
    @State private var refreshID = UUID()

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text("Sign-ins on this Mac")
                    .font(.title3.weight(.semibold))
                Spacer()
                if case .checking = state {
                    ProgressView().controlSize(.small)
                } else {
                    Button {
                        refreshID = UUID()
                    } label: {
                        Label("Refresh", systemImage: "arrow.clockwise")
                    }
                    .keyboardShortcut("r")
                    .clickTargetCursor()
                }
            }

            switch state {
            case .checking:
                Text("Checking AWS, Azure and Google Cloud…")
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: 140)
            case .loaded(let accounts, let checked):
                VStack(spacing: 12) {
                    row("aws", accounts.aws)
                    Divider()
                    row("azure", accounts.azure)
                    Divider()
                    row("gcp", accounts.gcp)
                }
                Text("Checked \(checked.formatted(date: .omitted, time: .standard))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            case .failed(let message):
                Label(message, systemImage: "exclamationmark.triangle")
                    .frame(maxWidth: .infinity, minHeight: 140)
            }

            Text("These are the default accounts available to Hypervibe on this Mac. Projects can use separate accounts to deploy.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(20)
        .frame(width: 520)
        .background(WindowFocusBridge())
        .task(id: refreshID) {
            state = .checking
            do {
                let accounts = try await load()
                guard !Task.isCancelled else { return }
                state = .loaded(accounts, Date())
            } catch HypervibeClientError.invalidExecutable {
                guard !Task.isCancelled else { return }
                state = .failed("Cloud accounts require the Hypervibe app with its bundled server.")
            } catch {
                guard !Task.isCancelled else { return }
                state = .failed("Couldn’t check cloud accounts. Click Refresh to try again.")
            }
        }
    }

    private func row(_ provider: String, _ account: CloudAccounts.Account) -> some View {
        HStack(spacing: 12) {
            ProviderLogo(provider: provider, size: 32)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(ProviderLogo.displayName(for: provider))
                    .font(.headline)
                switch account {
                case let .signedIn(user, accountID):
                    Text(verbatim: user)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                    if let accountID {
                        Text("Account \(accountID)")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                case .notSignedIn:
                    Text("No sign-in found").foregroundStyle(.secondary)
                case .unknown:
                    Text("Couldn’t verify sign-in").foregroundStyle(CompanionColor.warning)
                }
            }
            Spacer(minLength: 0)
        }
    }
}
