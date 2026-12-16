import Foundation

/// GitHub account names and links live only in the current app session.
public struct ProjectActivity: Equatable, Sendable {
    public struct TestRun: Identifiable, Equatable, Sendable {
        public let id: Int
        public let workflow: String
        public let url: URL
        public let date: Date
        public let status: RecentRunStatus
        public let current: Bool
        public struct Failure: Equatable, Sendable {
            public let url: URL
            public let date: Date
        }
        public let previousFailure: Failure?

        public var needsAttention: Bool {
            status == .failed || status == .blocked || (status != .succeeded && previousFailure != nil)
        }

        public var label: String {
            if !current { return needsAttention ? "Earlier failure" : "No current run" }
            switch status {
            case .succeeded: return previousFailure == nil ? "Passed" : "Passed after failure"
            case .failed: return "Failed"
            case .blocked: return "Blocked"
            case .running: return needsAttention ? "Running after failure" : "Running"
            case .pending: return needsAttention ? "Queued after failure" : "Queued"
            case .cancelled: return needsAttention ? "Failure unresolved" : "Cancelled"
            case .unknown: return needsAttention ? "Failure unresolved" : "Unknown"
            }
        }

        public var indicator: RecentRunStatus {
            if needsAttention { return .failed }
            return current ? status : .unknown
        }

        // A single passed suite must never hide a failure or an incomplete check.
        var priority: Int {
            if needsAttention { return 0 }
            if indicator != .succeeded { return 1 }
            return previousFailure == nil ? 3 : 2
        }
    }

    public struct TestGroup: Identifiable, Equatable, Sendable {
        public let title: String
        public var id: String { title }
        public let runs: [TestRun]
        public var summary: TestRun? { runs.min { $0.priority < $1.priority } }
    }

    public internal(set) var tests: [TestGroup]?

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
                title: "\(name) deploy run \(run.status.rawValue)",
                url: nil, status: run.status))
        }
        events.sort { $0.date == $1.date ? $0.id < $1.id : $0.date > $1.date }
    }
}
