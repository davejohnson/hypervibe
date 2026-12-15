import Foundation

/// A personal choice belongs to one registered project, independently of deployment credentials.
public struct ProjectLogins: Decodable, Equatable, Sendable {
    public enum Provider: String, Codable, Sendable, CaseIterable {
        case cloudrun, aws, azure
    }

    public struct Login: Decodable, Equatable, Sendable {
        public enum Status: String, Decodable, Sendable {
            case `default`, selected, signedIn = "signed_in", unavailable
        }
        public let status: Status
        public let account: String?
    }

    public let project: String
    public let projectId: String
    public let cloudrun: Login
    public let aws: Login
    public let azure: Login

    public subscript(provider: Provider) -> Login {
        switch provider {
        case .cloudrun: cloudrun
        case .aws: aws
        case .azure: azure
        }
    }
}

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
