import Foundation

/// For each cloud, the account this project chose on this Mac and whether its saved sign-in still works.
public struct ProjectSignIns: Decodable, Equatable, Sendable {
    public let gcp: State
    public let aws: State
    public let azure: State

    public init(gcp: State, aws: State, azure: State) {
        self.gcp = gcp
        self.aws = aws
        self.azure = azure
    }

    public enum State: Decodable, Equatable, Sendable {
        case signedIn(account: String)
        /// The cloud ended the sign-in, or none was made yet. Only AWS names the account without one.
        case signInNeeded(account: String?)
        case noAccount

        private enum Key: String, CodingKey { case status, account }

        public init(from decoder: Decoder) throws {
            let row = try decoder.container(keyedBy: Key.self)
            switch try row.decode(String.self, forKey: .status) {
            case "signed_in":
                let account = try row.decode(String.self, forKey: .account).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !account.isEmpty else {
                    throw HypervibeClientError.malformedResponse("Missing cloud account name.")
                }
                self = .signedIn(account: account)
            case "sign_in_needed":
                self = .signInNeeded(account: try row.decodeIfPresent(String.self, forKey: .account))
            case "no_account":
                self = .noAccount
            default:
                throw HypervibeClientError.malformedResponse("Unrecognized project sign-in status.")
            }
        }
    }

    /// The sign-in for a cloud by its display name, with the provider name Hypervibe signs in with.
    public func state(forCloud cloud: String) -> (login: String, state: State)? {
        switch cloud {
        case "Google Cloud": ("cloudrun", gcp)
        case "AWS": ("aws", aws)
        case "Azure": ("azure", azure)
        default: nil
        }
    }
}
