import Foundation

/// The companion displays the public device code. The core owns the device exchange and saved access.
public enum GitHubSignInStep: Decodable, Equatable, Sendable {
    public struct RepositoryAccess: Decodable, Equatable, Sendable {
        public enum State: String, Decodable, Sendable { case ready, choose, unknown }
        public let state: State
        public let repository: String
    }

    case waiting(code: String, page: URL, expires: Date)
    case connected(login: String, repositories: URL, access: RepositoryAccess?)

    private enum Keys: String, CodingKey { case status, userCode, verificationUrl, expiresAt, login, chooseUrl, repositoryAccess }
    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        func githubPage(_ key: Keys) throws -> URL {
            let url = try fields.decode(URL.self, forKey: key)
            guard url.scheme == "https", url.host == "github.com", url.user == nil,
                  url.password == nil, url.port == nil else {
                throw HypervibeClientError.malformedResponse("Hypervibe returned an invalid GitHub sign-in link.")
            }
            return url
        }
        switch try fields.decode(String.self, forKey: .status) {
        case "waiting":
            self = .waiting(code: try fields.decode(String.self, forKey: .userCode), page: try githubPage(.verificationUrl),
                expires: try Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(fields.decode(String.self, forKey: .expiresAt)))
        case "connected":
            self = .connected(login: try fields.decode(String.self, forKey: .login), repositories: try githubPage(.chooseUrl),
                access: try fields.decodeIfPresent(RepositoryAccess.self, forKey: .repositoryAccess))
        default:
            throw HypervibeClientError.malformedResponse("Hypervibe could not confirm the GitHub sign-in.")
        }
    }
}
