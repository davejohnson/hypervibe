import Foundation
import Testing
@testable import HypervibeCompanionCore

// Shapes follow what hv_status returns today (src/tools/core.tools.ts); the JSON
// here is written by hand, not captured.
struct CurrentCoreDashboardStatusEvidenceTests {
    private func status(_ observation: ObservationSummary) -> EnvironmentStatus {
        EnvironmentStatus.evaluate(
            EnvironmentSnapshot(name: "production", specRevision: 1, resources: [], observation: observation),
            projectName: "example"
        )
    }

    private func decode(_ json: String) throws -> ObservationSummary {
        try HypervibeResponseMapper.decodeObservation(Data(json.utf8), attemptedAt: Date(timeIntervalSince1970: 500), previous: nil)
    }

    @Test
    func respondingSiteDoesNotHideAFailedReleaseAlarmOrOverdueBackup() throws {
        let observation = try decode(#"""
        {"ok":true,"data":{"engine":"opentofu","workers":[],
          "workloads":[{"service":"web","kind":"web","deployment":"failed","activity":"running"}],
          "alarms":{"state":"reported","firing":1,"alarms":[{"name":"high-errors","state":"firing"}]},
          "nativeBackups":{"buckets":[{"storageName":"invoices","status":"overdue"}]}}}
        """#)
        let address = try #require(URL(string: "https://shop.example.com"))
        let environment = EnvironmentSnapshot(name: "production", specRevision: 1, resources: [
            ResourceSummary(id: "service:web", kind: .service, name: "web", desiredProvider: "aws", workloadKind: "web", isPublic: true)
        ], observation: observation, publicEndpointHealth: [
            PublicEndpointHealth(service: "web", url: address, ok: true, status: 200, latencyMs: 34, checkedAt: Date())
        ])
        let result = EnvironmentStatus.evaluate(environment, projectName: "shop")
        #expect(result.level == .attention)
        #expect(result.issues.count == 3)
        #expect(result.issues.contains { $0.title.contains("web") })
        #expect(result.issues.contains { $0.title.contains("high-errors") })
        #expect(result.issues.contains { $0.title.contains("invoices") })
        #expect(environment.appURL == address)
    }

    @Test
    func spendingAlertsRequireAReportedEnvironmentThresholdAndSurvivePartialFailure() throws {
        let observation = try decode(#"""
        {"ok":false,"error":{"code":"BLOCKED","message":"No access","details":{
          "spend":{"state":"reported","currency":"USD","monthToDate":80},
          "requestedSpendWarning":{"monthlyAmount":75,"currency":"USD"},
          "alarms":{"state":"reported","alarms":[{"name":"errors","state":"firing"}]}}}}
        """#)
        #expect(observation.health == .failed)
        #expect(status(observation).issues.contains { $0.title.contains("USD 75") })
        #expect(status(observation).issues.contains { $0.title.contains("errors") })
        let other = try decode(#"""
        {"ok":true,"data":{"engine":"opentofu","workers":[],"alarms":{"state":"unknown"},
          "spend":{"state":"reported","currency":"CAD","monthToDate":80},
          "requestedSpendWarning":{"monthlyAmount":75,"currency":"USD"} }}
        """#)
        #expect(status(other).issues.isEmpty)
        #expect(other.partialEvidence?.first?.contains("unavailable") == true)
    }

    @Test
    func oneRespondingWebServiceCannotSpeakForAnUncheckedOne() throws {
        let observation = try decode(#"{"ok":true,"data":{"engine":"opentofu","workers":[]}}"#)
        let address = try #require(URL(string: "https://api.example.com"))
        let environment = EnvironmentSnapshot(name: "staging", specRevision: 1, resources: ["web", "api"].map {
            ResourceSummary(id: "service:\($0)", kind: .service, name: $0, desiredProvider: "aws", workloadKind: "web", isPublic: true)
        }, observation: observation, publicEndpointHealth: [
            PublicEndpointHealth(service: "api", url: address, ok: true, status: 200, latencyMs: 34, checkedAt: Date())
        ])
        #expect(!environment.isResponding)
        #expect(environment.uncheckedServices == ["web"])
        #expect(EnvironmentStatus.evaluate(environment, projectName: "shop").level == .unknown)
    }

    @Test
    func missingWorkerAndFailedWorkerEachRaiseOneIssue() throws {
        let observation = try decode(#"""
        {"ok":true,"data":{"engine":"opentofu","workers":[
          {"service":"mail","mode":"always-on","deployment":"failed","activity":"unknown"},
          {"service":"queue","mode":"always-on","deployment":"failed","activity":"failed"}],
          "workloads":[
          {"service":"mail","kind":"worker","deployment":"failed","activity":"unknown","presence":"absent"},
          {"service":"queue","kind":"worker","deployment":"failed","activity":"failed","presence":"present"}]}}
        """#)
        let issues = status(observation).issues
        #expect(issues.filter { $0.title.contains("mail") }.count == 1)
        #expect(issues.filter { $0.title.contains("queue") }.count == 1)
    }

    @Test
    func failedReadDoesNotReplayAnOldServiceFailure() throws {
        let previous = try decode(#"""
        {"ok":true,"data":{"verified":true,"inSync":true,"services":[
          {"name":"web","status":"failed","url":"https://web.example.com","customDomains":[]}]}}
        """#)
        #expect(status(previous).level == .down)
        let failed = HypervibeResponseMapper.failedObservation(attemptedAt: Date(), previous: previous)
        #expect(status(failed).level == .attention)
        #expect(failed.service(named: "web") == nil)
    }

    @Test
    func idleWebAndDisabledAlarmsAreNotFailures() throws {
        let observation = try decode(#"""
        {"ok":true,"data":{"engine":"opentofu","workers":[],
          "workloads":[{"service":"web","kind":"web","deployment":"ready","activity":"idle","running":0}],
          "alarms":{"state":"off"},"nativeBackups":{"database":{"status":"current"}}}}
        """#)
        #expect(status(observation).issues.isEmpty)
    }

    @Test
    func partialBackupEvidenceIsShownAndNeverHealthy() throws {
        // A partial answer has no inSync at all.
        let observation = try decode(#"""
        {"ok":true,"data":{"environment":"production","partial":true,"verified":false,
          "retainedDatabases":[{"componentId":"c1","provider":"cloudsql","externalId":"db-1","observation":"present","status":"RUNNABLE"},
                               {"componentId":"c2","provider":"cloudsql","externalId":"db-2","observation":"unknown","reason":"The provider could not verify the exact bound database."}],
          "backupReadiness":{"ready":false,"policyReady":true,"recoveryPointReady":false,"restoreReady":false,"resources":[],"gaps":["No recovery point in the last day."]}},
         "warnings":["Full infrastructure drift is unavailable. Only the listed operations were observed."]}
        """#)
        #expect(observation.health == .unverified)
        #expect(!observation.verified)
        #expect(observation.latestSuccessfulAt == nil)
        let facts = try #require(observation.partialEvidence)
        #expect(facts.contains("Database db-1 (cloudsql): present, RUNNABLE"))
        #expect(facts.contains("Database db-2 (cloudsql): not verified"))
        #expect(facts.contains("Backups: not ready. No recovery point in the last day."))
        #expect(status(observation).level != .good)
    }

    @Test
    func partialEngineAnswerKeepsItsDatabaseFacts() throws {
        let observation = try decode(#"""
        {"ok":true,"data":{"environment":"production","engine":"opentofu","workers":"not read","partial":true,
          "retainedDatabases":[{"componentId":"c1","provider":"cloudsql","externalId":"db-1","observation":"present","status":"RUNNABLE"}]}}
        """#)
        #expect(observation.health == .unverified)
        #expect(observation.workers == nil)
        #expect(observation.partialEvidence == ["Database db-1 (cloudsql): present, RUNNABLE"])
    }

    @Test
    func partialEvidenceWithReadyBackupsStillIsNotHealthy() throws {
        let observation = try decode(#"""
        {"ok":true,"data":{"environment":"production","partial":true,"verified":false,
          "backupReadiness":{"ready":true,"policyReady":true,"recoveryPointReady":true,"restoreReady":true,"resources":[],"gaps":[]}}}
        """#)
        #expect(observation.health == .unverified)
        #expect(observation.partialEvidence == ["Backups: ready"])
        #expect(status(observation).level != .good)
    }

    @Test
    func completeHealthyAnswerIsUnchanged() throws {
        let observation = try decode(#"""
        {"ok":true,"data":{"environment":"production","verified":true,"inSync":true,"drift":[],"observedAt":"2026-11-17T12:00:00.000Z"}}
        """#)
        #expect(observation.health == .inSync)
        #expect(observation.partialEvidence == nil)
        #expect(status(observation).level == .good)
        #expect(status(observation).issues.isEmpty)
    }

    @Test
    func aCompleteAnswerMissingInSyncIsStillMalformed() throws {
        #expect(throws: DecodingError.self) {
            _ = try decode(#"{"ok":true,"data":{"environment":"production","verified":true}}"#)
        }
    }

    private func engineObservation(_ worker: WorkerObservation) -> ObservationSummary {
        ObservationSummary(health: .unverified, verified: false, driftCount: 0, unmanagedCount: 0, blockedProviders: [],
                           latestAttemptAt: Date(timeIntervalSince1970: 500), latestSuccessfulAt: nil, engine: "opentofu", workers: [worker])
    }

    @Test
    func requestedPauseDistinguishesTheObservedWorkerCount() {
        let worker = WorkerObservation(service: "queue", mode: "pause-requested", instances: 1, wakerState: nil, lastWakeAt: nil,
                                       pendingWork: nil, pendingWorkReadFailed: false)
        #expect(worker.configurationSummary == "Pause requested · 1 configured instance")
    }

    @Test
    func failedAlwaysOnWorkerReportsTheWorkloadNotAWakeUpCheck() throws {
        let worker = WorkerObservation(service: "mailer", mode: "always-on", instances: 1, wakerState: nil, lastWakeAt: nil,
                                       pendingWork: nil, pendingWorkReadFailed: false, activity: "failed", running: 0)
        let issue = try #require(status(engineObservation(worker)).issues.first)
        #expect(issue.title == "mailer has failed in production")
        #expect(!issue.title.localizedCaseInsensitiveContains("wake"))
        #expect(issue.chatPrompt?.localizedCaseInsensitiveContains("wake") == false)
        #expect(status(engineObservation(worker)).label == "Worker failed")
    }

    @Test
    func wakeUpGuidanceAppearsOnlyForAWakeUpFailure() throws {
        let worker = WorkerObservation(service: "queue", mode: "on-demand", instances: 0, wakerState: "FAILED", lastWakeAt: nil,
                                       pendingWork: nil, pendingWorkReadFailed: false)
        let issue = try #require(status(engineObservation(worker)).issues.first)
        #expect(issue.title == "queue's wake-up check needs attention in production")
        #expect(issue.chatPrompt?.localizedCaseInsensitiveContains("wake-up") == true)
        #expect(status(engineObservation(worker)).label == "Worker needs attention")
    }
}
