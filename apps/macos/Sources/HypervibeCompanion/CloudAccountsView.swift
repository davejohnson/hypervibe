import HypervibeCompanionCore
import SwiftUI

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
