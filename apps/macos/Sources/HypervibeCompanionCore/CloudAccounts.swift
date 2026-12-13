import Foundation

/// The default sign-ins on this Mac, independent of any project's deployment credentials.
public struct CloudAccounts: Decodable, Equatable, Sendable {
    public let aws: Account
    public let azure: Account
    public let gcp: Account

    public enum Account: Decodable, Equatable, Sendable {
        case signedIn(user: String, accountID: String?)
        case notSignedIn
        case unknown

        private enum Key: String, CodingKey { case status, user, accountId }

        public init(from decoder: Decoder) throws {
            let row = try decoder.container(keyedBy: Key.self)
            switch try row.decode(String.self, forKey: .status) {
            case "signed_in":
                let user = try row.decode(String.self, forKey: .user).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !user.isEmpty else {
                    throw HypervibeClientError.malformedResponse("Missing cloud account name.")
                }
                self = .signedIn(user: user, accountID: try row.decodeIfPresent(String.self, forKey: .accountId))
            case "not_signed_in":
                self = .notSignedIn
            case "unknown":
                self = .unknown
            default:
                throw HypervibeClientError.malformedResponse("Unrecognized cloud sign-in status.")
            }
        }
    }
}
