import Foundation

/// GitHub account names and links live only in the current app session.
public struct ProjectActivity: Equatable, Sendable {
    public struct Event: Identifiable, Equatable, Sendable {
        public let id: String
        public let date: Date
        public let title: String
        public let url: URL?
        public let status: RecentRunStatus?
    }

    public internal(set) var events: [Event] = []
    public internal(set) var unavailable: [String] = []

    mutating func includeDeployments(_ runs: [RecentRunSummary], environments: Set<String>) {
        for run in runs where run.type == "deploy" {
            guard let name = run.environment, environments.contains(name),
                  let date = run.completedAt ?? run.startedAt else { continue }
            events.append(Event(id: "deploy-\(run.id)", date: date,
                title: run.status == .succeeded ? "\(name) deployed" : "\(name) deployment · \(run.status.rawValue)",
                url: nil, status: run.status))
        }
        events.sort { $0.date == $1.date ? $0.id < $1.id : $0.date > $1.date }
    }
}
