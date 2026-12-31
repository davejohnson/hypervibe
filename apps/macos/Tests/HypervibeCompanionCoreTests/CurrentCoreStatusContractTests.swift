import Foundation
import Testing
@testable import HypervibeCompanionCore

struct CurrentCoreStatusContractTests {
    private func fixture(_ name: String) throws -> Data {
        let url = try #require(Bundle.module.url(forResource: "current-core-status", withExtension: "json"))
        let captured = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        return try JSONSerialization.data(withJSONObject: #require(captured[name]))
    }

    @Test(arguments: ["gcp", "gcpNoWorkers", "aws", "azure"])
    func engineStatusFromCurrentCoreDoesNotInventDrift(_ name: String) throws {
        let observation = try HypervibeResponseMapper.decodeObservation(
            fixture(name), attemptedAt: Date(timeIntervalSince1970: 500), previous: nil
        )
        #expect(observation.health == .unverified)
        #expect(!observation.verified)
        #expect(observation.latestSuccessfulAt == nil)
        #expect(observation.engine == "opentofu")
        #expect(observation.infrastructureStatus?.contains("Drift not observed here") == true)
        #expect(observation.infrastructureStatus?.contains("hv_plan scope=\"infrastructure\"") == true)
        if name == "aws" || name == "azure" { #expect(observation.workers == []) }
        if name == "gcpNoWorkers" { #expect(observation.workers == []) }
    }

    @Test
    func decodesObservedWorkerActivityAndOlderServers() throws {
        let object = try #require(JSONSerialization.jsonObject(with: fixture("aws")) as? [String: Any])
        var payload = try #require(object["data"] as? [String: Any])
        for (state, expected) in [("idle", "Idle · scaled to zero"), ("unknown", "Current activity unknown")] {
            payload["workers"] = [["service": "queue", "mode": "on-demand", "activity": state]]
            let response = object.merging(["data": payload]) { _, latest in latest }
            let result = try HypervibeResponseMapper.decodeObservation(JSONSerialization.data(withJSONObject: response), attemptedAt: Date(), previous: nil)
            #expect(result.workers?.first?.activitySummary == expected)
        }
        payload["workers"] = "not read"
        let previous = object.merging(["data": payload]) { _, latest in latest }
        let legacy = try HypervibeResponseMapper.decodeObservation(JSONSerialization.data(withJSONObject: previous), attemptedAt: Date(), previous: nil)
        #expect(legacy.workers == nil)
    }

    @Test
    func lifecycleAndPlannedProviderResponsesKeepTheirOwnContracts() throws {
        let observation = try HypervibeResponseMapper.decodeObservation(
            fixture("lifecycle"), attemptedAt: Date(timeIntervalSince1970: 500), previous: nil
        )
        #expect(observation.verified)
        #expect(observation.engine == nil)
        // The dashboard lists each waiting change with Hypervibe's reason for it.
        #expect(observation.driftedResources == [
            DriftedResource(
                kind: "service", name: "web", actionType: "create", provider: "fixture-lifecycle-hosting",
                reason: "Service \"web\" is not deployed on fixture-lifecycle-hosting"
            ),
        ])
        #expect(throws: HypervibeClientError.self) {
            try HypervibeResponseMapper.decodeObservation(
                fixture("plannedProvider"), attemptedAt: Date(timeIntervalSince1970: 500), previous: nil
            )
        }
    }

    @Test
    func workersKeepZeroAndUnknownDistinctWithoutClaimingApplicationHealth() throws {
        let observation = try HypervibeResponseMapper.decodeObservation(
            fixture("gcp"), attemptedAt: Date(timeIntervalSince1970: 500), previous: nil
        )
        let workers = try #require(observation.workers)
        #expect(workers.count == 4)
        let sleeping = try #require(workers.first { $0.service == "queue-worker" })
        #expect(sleeping.instances == 0)
        #expect(sleeping.pendingWork == 0)
        #expect(sleeping.lastWakeAt != nil)
        #expect(sleeping.configurationSummary == "On demand · 0 configured instances")
        #expect(sleeping.activitySummary == "0 pending tasks")
        #expect(!sleeping.needsAttention)
        #expect(workers.first { $0.service == "always-worker" }?.configurationSummary == "Always on · 2 configured instances")
        #expect(workers.first { $0.service == "unobserved-worker" }?.instances == nil)
        #expect(workers.first { $0.service == "unobserved-worker" }?.configurationSummary.contains("not observed") == true)
        #expect(workers.first { $0.service == "blocked-worker" }?.activitySummary == "Wake-up check cannot read pending work")
        #expect(observation.services == nil)
        let environment = EnvironmentSnapshot(name: "testing", specRevision: 1, resources: [], observation: observation)
        let status = EnvironmentStatus.evaluate(environment, projectName: "example")
        #expect(status.level == .attention)
        #expect(status.label == "Worker needs attention")
        #expect(status.issues.count == 1)
    }

    @Test
    func unobservedWorkersAndFailedRefreshDoNotBecomeHealthyOrLoseEngineContext() throws {
        let observation = try HypervibeResponseMapper.decodeObservation(
            fixture("aws"), attemptedAt: Date(timeIntervalSince1970: 500), previous: nil
        )
        let environment = EnvironmentSnapshot(name: "testing", specRevision: 1, resources: [], observation: observation)
        let status = EnvironmentStatus.evaluate(environment, projectName: "example")
        #expect(status.level == .unknown)
        #expect(status.label == "Drift not checked")
        let failed = HypervibeResponseMapper.failedObservation(attemptedAt: Date(timeIntervalSince1970: 900), previous: observation)
        #expect(failed.health == .failed)
        #expect(failed.engine == "opentofu")
        #expect(failed.workers == observation.workers)
        #expect(failed.latestSuccessfulAt == nil)
        #expect(try JSONDecoder().decode(ObservationSummary.self, from: JSONEncoder().encode(failed)) == failed)
    }

    @Test
    func malformedLifecycleEvidenceStillFailsInsteadOfDefaultingToSuccess() throws {
        var envelope = try #require(JSONSerialization.jsonObject(with: fixture("lifecycle")) as? [String: Any])
        var data = try #require(envelope["data"] as? [String: Any])
        data.removeValue(forKey: "verified"); envelope["data"] = data
        let malformed = try JSONSerialization.data(withJSONObject: envelope)
        #expect(throws: DecodingError.self) {
            try HypervibeResponseMapper.decodeObservation(malformed, attemptedAt: Date(), previous: nil)
        }
    }

    // The rest of a refresh: spec, recent runs and connections, captured from the
    // current commands. A changed answer shape must fail here, not in the app.
    @Test func githubShowsTheDeviceCodeAndRepositoryDecision() throws {
        let waiting = try HypervibeResponseMapper.decodeGitHubSignIn(refreshFixture("gitHubWaiting"))
        guard case let .waiting(code, page, expires) = waiting else { Issue.record("Missing GitHub device code"); return }
        #expect(code == "ABCD-EFGH")
        #expect(page.absoluteString == "https://github.com/login/device")
        #expect(expires == ISO8601DateFormatter().date(from: "2026-11-17T12:15:00Z"))
        for state in [GitHubSignInStep.RepositoryAccess.State.ready, .choose, .unknown] {
            let connected = try HypervibeResponseMapper.decodeGitHubSignIn(refreshFixture("gitHub" + state.rawValue))
            guard case let .connected(login, repositories, access) = connected else { Issue.record("Missing GitHub sign-in"); return }
            #expect(login == "octo")
            #expect(repositories.host == "github.com")
            #expect(access?.repository == "example/companion-refresh")
            #expect(access?.state == state)
        }
    }

    private func refreshFixture(_ name: String) throws -> Data {
        let url = try #require(Bundle.module.url(forResource: "current-core-refresh", withExtension: "json"))
        let captured = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        return try JSONSerialization.data(withJSONObject: #require(captured[name]))
    }

    @Test
    func cloudAccountsKeepMissingAndUnconfirmedSignInsSeparate() throws {
        let accounts = try HypervibeResponseMapper.decodeCloudAccounts(refreshFixture("cloudAccounts"))
        #expect(accounts.aws == .signedIn(user: "pat (session for Deploy)", accountID: "123456789012"))
        #expect(accounts.azure == .notSignedIn)
        #expect(accounts.gcp == .unknown)
    }

    @Test
    func projectSignInsSeparateSignedInFromNeededAndNotChosen() throws {
        let signIns = try HypervibeResponseMapper.decodeProjectSignIns(refreshFixture("signIns"))
        #expect(signIns.gcp == .signedIn(account: "pat@example.org"))
        #expect(signIns.aws == .signInNeeded(account: "user/pat · 123456789012"))
        #expect(signIns.azure == .noAccount)
        #expect(signIns.state(forCloud: "AWS")?.login == "aws")
        #expect(signIns.state(forCloud: "Google Cloud")?.login == "cloudrun")
        #expect(signIns.state(forCloud: "Unknown") == nil)
    }

    @Test
    func refreshDecodesTheCurrentSpecRunsAndConnections() throws {
        let topology = try HypervibeResponseMapper.decodeTopology(refreshFixture("spec"))
        #expect(topology.projectName == "companion-refresh")
        #expect(topology.environments.map(\.name) == ["production"])
        #expect(topology.environments.first?.resources.contains { $0.name == "web" } == true)

        let runs = try HypervibeResponseMapper.decodeRuns(refreshFixture("runs"))
        #expect(runs.count == 1)
        #expect(runs.first?.status == .succeeded)
        #expect(runs.first?.environment == "production")

        let renamed = try HypervibeResponseMapper.decodeTopology(refreshFixture("renamedTopology"))
        #expect(renamed.environments.map(\.name) == ["live"])
        #expect(renamed.environments.first?.releaseKey == "production")

        let connections = try HypervibeResponseMapper.decodeConnections(refreshFixture("connections"))
        #expect(connections.map(\.provider) == ["github"])
        #expect(connections.first?.scope == "example/companion-refresh")

        let catalog = try HypervibeResponseMapper.decodeConnectionCatalog(refreshFixture("catalog"))
        #expect(!catalog.providers.isEmpty)

        // The dashboard shows what this project needs. Another project's saved
        // credential is in the catalog but is not one of this project's needs.
        let needs = try HypervibeResponseMapper.decodeConnectionNeeds(refreshFixture("connectionNeeds"))
        #expect(needs == [
            ConnectionNeed(provider: "cloudrun", status: .missing, purposes: ["hosting"], environments: ["production"]),
            ConnectionNeed(provider: "cloudsql", status: .missing, purposes: ["database"], environments: ["production"]),
        ])
        #expect(catalog.connections.contains { $0.provider == "sendgrid" })
        #expect(!catalog.connections.contains { saved in needs.contains { $0.mayUse(saved) } })
        #expect(HypervibeMCPClient.connectionNeedsArguments(projectName: "shop")
            == ["project": "shop", "view": "requirements"])

        let iosUpgradeNeeds = try HypervibeResponseMapper.decodeConnectionNeeds(refreshFixture("iosPluginMissingNeeds"))
        let appStoreNeed = try #require(iosUpgradeNeeds.first { $0.provider == "appstoreconnect" })
        #expect(appStoreNeed.status == .pluginMissing)
        #expect(appStoreNeed.guidance?.contains("hypervibe plugin add @hypervibe/plugin-appstoreconnect") == true)

        let cloudflareUpgradeNeeds = try HypervibeResponseMapper.decodeConnectionNeeds(refreshFixture("cloudflareUpgradeNeeds"))
        let cloudflareNeed = try #require(cloudflareUpgradeNeeds.first { $0.provider == "cloudflare" })
        #expect(cloudflareNeed.status == .pluginMissing)
        #expect(cloudflareNeed.scope == "example.com")
        #expect(cloudflareNeed.guidance?.contains("hypervibe plugin add @hypervibe/plugin-cloudflare") == true)

        let sendgridUpgradeNeeds = try HypervibeResponseMapper.decodeConnectionNeeds(refreshFixture("sendgridUpgradeNeeds"))
        let sendgridNeed = try #require(sendgridUpgradeNeeds.first { $0.provider == "sendgrid" })
        #expect(sendgridNeed.status == .pluginMissing)
        #expect(sendgridNeed.guidance?.contains("hypervibe plugin add @hypervibe/plugin-sendgrid") == true)

        let stripeUpgradeNeeds = try HypervibeResponseMapper.decodeConnectionNeeds(refreshFixture("stripeUpgradeNeeds"))
        let stripeNeed = try #require(stripeUpgradeNeeds.first { $0.provider == "stripe" })
        #expect(stripeNeed.status == .pluginMissing)
        #expect(stripeNeed.guidance?.contains("hypervibe plugin add @hypervibe/plugin-stripe") == true)
    }

    @Test
    func actionsUsageDecodesTheCurrentAnswer() throws {
        let usage = try #require(try HypervibeResponseMapper.decodeActionsUsage(refreshFixture("ciUsage")))
        #expect(usage == .reported(ActionsUsage.Report(
            account: "example",
            currency: "USD",
            through: "2026-11-16",
            accountTotals: .init(minutes: 550, usage: 15.2, billable: 8),
            projectTotals: .init(minutes: 400, usage: 3.2, billable: 0),
            projectedUsage: 28.5,
            projectedBillable: 15
        )))
        #expect(usage.headline == "GitHub Actions $8.00 billed so far")
        #expect(usage.caption == "example's account, through Nov 16")
        #expect(usage.lines.map { "\($0.label): \($0.value)" } == [
            "Billed so far this month: $8.00",
            "On track to be billed: $15.00",
            "This project's part of the bill: $0.00",
            "Minutes run, charged or free: 550 minutes · 400 minutes here",
        ])
        #expect(HypervibeMCPClient.actionsUsageArguments(projectName: "shop")
            == ["project": "shop", "include": ["usage"]])
        // An answer with no usage section (an older Hypervibe) shows nothing.
        #expect(try HypervibeResponseMapper.decodeActionsUsage(refreshFixture("ciDefinitions")) == nil)
    }

    @Test
    func unreadableActionsUsageIsShownAsItsReasonNeverAsZero() throws {
        let blocked = Data(#"{"ok":true,"data":{"usage":{"state":"unknown","reason":"Its token needs the \"user\" scope."}}}"#.utf8)
        let usage = try #require(try HypervibeResponseMapper.decodeActionsUsage(blocked))
        #expect(usage == .unknown(reason: "Its token needs the \"user\" scope."))
        #expect(usage.lines.isEmpty)
        #expect(usage.headline == "GitHub Actions not available")
        // A report missing its totals is not a report.
        let partial = Data(#"{"ok":true,"data":{"usage":{"state":"reported","account":"a","currency":"USD","through":"2026-11-02"}}}"#.utf8)
        #expect(try HypervibeResponseMapper.decodeActionsUsage(partial) == .unknown(reason: "GitHub Actions usage is not available."))
        // Early in the month the estimate is the word "unknown".
        let early = Data(#"{"ok":true,"data":{"usage":{"state":"reported","account":"a","currency":"USD","through":"2026-11-02","accountTotals":{"minutes":1,"usage":1,"billable":0},"repositoryTotals":{"minutes":1,"usage":1,"billable":0},"projectedUsage":"unknown","projectedBillable":"unknown"}}}"#.utf8)
        let lines = try #require(try HypervibeResponseMapper.decodeActionsUsage(early)).lines
        #expect(lines.contains(.init(label: "On track to be billed", value: "Too early in the month to say")))
        #expect(lines.contains(.init(label: "Minutes run, charged or free", value: "1 minute · 1 minute here")))
    }

    @Test
    func historicalEnvironmentCannotSupplyACurrentDeployment() throws {
        let answer = Data(#"""
        {"ok":true,"data":{"runs":[
          {"id":"old","environment":"live","historicalEnvironment":true,"status":"succeeded","type":"deploy"},
          {"id":"new","environment":"live","environmentKey":"production","status":"running","type":"deploy"}
        ]}}
        """#.utf8)
        let current = try HypervibeResponseMapper.decodeRuns(answer)
        #expect(current.map(\.id) == ["new"])
    }

    @Test
    func recentActivityMatchesOnlyPushCommitsAndEnabledEnvironments() throws {
        let answer = try refreshFixture("activity")
        var activity = try HypervibeResponseMapper.decodeActivity(answer, environments: ["production"])
        let date = try #require(ISO8601DateFormatter().date(from: "2026-11-17T11:02:00Z"))
        activity.includeDeployments(["production", "hidden"].map {
            RecentRunSummary(id: $0, environment: $0, type: "deploy", status: .succeeded, startedAt: nil, completedAt: date)
        }, environments: ["production"])
        #expect(activity.events.map(\.title) == [
            "production release failed", "production release succeeded · PR #12", "production deploy run succeeded",
            "PR #12 merged by automation-bot", "PR #9 merged"
        ])
        #expect(activity.events.first?.url?.absoluteString == "https://github.com/example/companion-refresh/actions/runs/59")
        #expect(activity.events.last?.url?.absoluteString == "https://github.com/example/companion-refresh/pull/9")
        let other = try HypervibeResponseMapper.decodeActivity(answer, environments: ["staging"])
        #expect(other.events.map(\.id) == ["pr-12", "pr-9"])
        let tests = try #require(activity.tests)
        #expect(tests == other.tests)
        #expect(tests.map(\.title) == ["Tests on trunk", "Scheduled tests"])
        let scheduled = try #require(tests.last)
        #expect(scheduled.summary?.id == 68)
        #expect(scheduled.summary?.needsAttention == true)
        #expect(scheduled.runs.last?.label == "Passed")
        let summary = try #require(tests.first?.summary)
        #expect(summary.label == "Passed after failure")
        #expect(!summary.needsAttention)
        #expect(summary.url.absoluteString == "https://github.com/example/companion-refresh/actions/runs/57")
        #expect(summary.previousFailure?.url.absoluteString == "https://github.com/example/companion-refresh/actions/runs/52")
        #expect(summary.previousFailure?.date == ISO8601DateFormatter().date(from: "2026-11-17T11:10:00Z"))
        let partial = try HypervibeResponseMapper.decodeActivity(refreshFixture("partialActivity"), environments: ["production"])
        #expect(partial.tests == nil)
        #expect(partial.unavailable == ["Pull requests"])
        #expect(partial.events.count == 2)
        #expect(!partial.events.contains { $0.title.contains("PR") })
    }

    @Test
    func otherScreensDecodeTheCurrentAnswers() throws {
        let guidance = try HypervibeResponseMapper.decodeConnectionGuidance(refreshFixture("guidance"))
        _ = guidance
        let definitions = try HypervibeResponseMapper.decodeCIDefinitionCatalog(refreshFixture("ciDefinitions"))
        #expect(definitions.definitions.map(\.id) == ["101"])
        let variables = try HypervibeResponseMapper.decodeHostingVariables(refreshFixture("variables"))
        _ = variables
        let health = try HypervibeResponseMapper.decodePublicEndpointHealth(
            refreshFixture("health"), fallbackService: "web", checkedAt: Date(timeIntervalSince1970: 500)
        )
        let endpoint = try HypervibeResponseMapper.decodePublicEndpointHealth(
            refreshFixture("publicHealth"), fallbackService: "web", checkedAt: Date(timeIntervalSince1970: 500)
        )
        #expect(endpoint.url == health.url)
        #expect(endpoint.ok)
        #expect(throws: HypervibeClientError.self) {
            try HypervibeResponseMapper.decodePublicEndpointHealth(refreshFixture("publicHealth"), fallbackService: "wrong", checkedAt: Date())
        }
        let removed = try HypervibeResponseMapper.decodeConnectionMutation(refreshFixture("removed"))
        _ = removed
        let dispatched = try HypervibeResponseMapper.decodeCIDeployment(refreshFixture("ciDeployment"))
        #expect(dispatched.status == "pending")
    }
}
