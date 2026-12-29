import Foundation
import Testing
@testable import HypervibeCompanionCore

struct CurrentCoreProjectStatusTests {
    private let projectID = UUID()
    private let appURL = URL(string: "https://app.example.com")!

    @Test
    func connectionBadgesOnlyVerifyTheSelectedEnvironmentAndRequireEveryScope() {
        let live = environment("blue", health: .inSync)
        let shared = ConnectionNeed(provider: "github", status: .verified)
        let dev = ConnectionNeed(provider: "github", status: .missing, environments: ["dev"])
        let saved = ConnectionNeed(provider: "github", status: .unverified, environments: ["blue"])
        let plugin = ConnectionNeed(provider: "appstoreconnect", status: .pluginMissing, environments: ["blue"], guidance: "Install @hypervibe/plugin-appstoreconnect")
        #expect(ConnectionNeed.combinedStatus([]) == nil)
        #expect(ConnectionNeed.combinedStatus([shared, dev].filter { $0.applies(to: live) }) == .verified)
        #expect(ConnectionNeed.combinedStatus([shared, saved].filter { $0.applies(to: live) }) == .unverified)
        #expect(ConnectionNeed.combinedStatus([shared, saved, plugin].filter { $0.applies(to: live) }) == .pluginMissing)
        #expect(ConnectionNeed.combinedStatus([shared, saved, plugin, dev]) == .missing)
    }

    @Test
    func focusOpensOnPrimaryThenProductionAndKeepsAnExplicitChoice() {
        let preview = environment("production", health: .failed, production: false)
        let loneCandidate = environment("north", health: .inSync)
        let live = environment("public", health: .inSync, production: true)
        let other = environment("blue", health: .inSync, production: true)
        let snapshot = snapshot([preview, loneCandidate, live])
        #expect(snapshot.selectedEnvironment() == live)
        #expect(snapshot.selectedEnvironment(preview.releaseKey) == preview)
        #expect(snapshot.selectedEnvironment("removed") == nil)
        #expect(self.snapshot([preview]).selectedEnvironment() == preview)
        #expect(self.snapshot([preview, loneCandidate]).selectedEnvironment() == loneCandidate)
        #expect(self.snapshot([live, other]).selectedEnvironment() == other)
        #expect(self.snapshot([preview, environment("preview", health: .inSync, production: false)])
            .selectedEnvironment()?.name == "preview")
        #expect(self.snapshot([]).selectedEnvironment() == nil)
    }

    /// Mid-move, the old production keeps the address in its settings but hands
    /// visitors to the new one. The new one is the app; the old one is paused.
    @Test
    func anEnvironmentThatHandedItsAddressOnIsPausedNotBroken() throws {
        let old = EnvironmentSnapshot(
            name: "production", specRevision: 1,
            resources: [ResourceSummary(id: "web", kind: .service, name: "web", desiredProvider: "railway", isPublic: true)],
            production: true,
            observation: observation(.inSync, services: [
                ServiceObservation(name: "web", status: .failed, url: nil, customDomains: []),
            ]),
            trafficTarget: "production-next"
        )
        let new = EnvironmentSnapshot(
            name: "production-next", specRevision: 1,
            resources: [ResourceSummary(id: "web", kind: .service, name: "web", desiredProvider: "cloudrun", isPublic: true)],
            production: true,
            observation: observation(.inSync, services: [
                ServiceObservation(name: "web", status: .running, url: appURL, customDomains: []),
            ]),
            publicEndpointHealth: [PublicEndpointHealth(service: "web", url: appURL, ok: true, status: 200, latencyMs: 80, checkedAt: Date(timeIntervalSince1970: 1))],
            publicDomain: "shop.example.com"
        )
        #expect(snapshot([old, new]).selectedEnvironment() == new)

        let paused = EnvironmentStatus.evaluate(old, projectName: "shop")
        #expect(paused.issues.isEmpty)
        #expect(paused.label == "Paused · visitors go to production-next")
        #expect(old.appURL == nil)

        #expect(new.appURL == URL(string: "https://shop.example.com"))
        #expect(new.appCheck?.latencyMs == 80)
    }

    @Test
    func aRespondingAppIsReportedAsRunningWithItsAddress() {
        let status = evaluate([
            environment("product-review", health: .inSync, endpointOK: true, production: false),
            environment("green", health: .inSync, endpointOK: true, production: true),
            environment("blue", health: .inSync, endpointOK: true, url: appURL, production: true, isPrimary: true),
        ])

        #expect(status.level == .good)
        #expect(status.headline == "Everything is running")
        #expect(status.issues.isEmpty)
        #expect(status.liveURL == appURL)
    }

    @Test
    func aCheckedEnvironmentCannotSpeakForAnUncheckedOne() {
        let preview = environment("preview", health: .unverified)
        let live = environment("live", health: .inSync, endpointOK: true, url: appURL, production: true)
        let checked = environment("jobs", health: .inSync)
        let responding = environment("preview", health: .unverified, endpointOK: true)
        for environments in [[live, preview], [preview, checked], [live, responding]] {
            let status = evaluate(environments)
            #expect(status.level == .unknown)
            #expect(status.headline == "Environment checks are incomplete")
            #expect(status.issues.isEmpty)
        }
        #expect(evaluate([live, preview]).liveURL == appURL)
    }

    @Test
    func openAppStaysWithItsChosenEnvironmentWhenOnlyAPreviewHasAnAddress() {
        let primary = environment("blue", health: .unverified, production: true, isPrimary: true)
        let preview = environment("product-review", health: .inSync, endpointOK: true, production: false)
        #expect(evaluate([primary, preview]).liveURL == nil)
        #expect(preview.observation?.service(named: "web")?.preferredURL != nil)
    }

    @Test
    func oldSnapshotsUseOnlyAnUnambiguousEnvironmentForTheProjectLink() {
        let first = environment("blue", health: .inSync, endpointOK: true, url: appURL)
        let second = environment("production", health: .inSync, endpointOK: true)
        let live = environment("green", health: .inSync, endpointOK: true, url: appURL, production: true)
        #expect(evaluate([first]).liveURL == appURL)
        #expect(evaluate([first, second]).liveURL == nil)
        #expect(evaluate([second, live]).liveURL == appURL)
        let anotherLive = environment("orange", health: .inSync, endpointOK: true, production: true)
        #expect(evaluate([live, anotherLive]).liveURL == nil)
    }

    @Test
    func anAppThatStopsRespondingOutranksWaitingChanges() {
        let status = evaluate([
            environment("staging", health: .drifted),
            environment("production", health: .inSync, endpointOK: false, httpStatus: 503),
        ])

        #expect(status.level == .down)
        #expect(status.headline == "1 service is down")
        #expect(status.issues.first?.title == "web is not responding in production (HTTP 503)")
        #expect(status.issues.map(\.level) == [.down, .attention])
        #expect(status.issues.first?.chatPrompt?.contains("production environment of shop") == true)
    }

    @Test
    func aServiceTheCloudReportsAsFailedIsDownEvenWithoutAPublicAddress() {
        let failed = EnvironmentSnapshot(
            name: "production",
            specRevision: 1,
            resources: [],
            observation: observation(.inSync, services: [
                ServiceObservation(name: "worker", status: .failed, url: nil, customDomains: []),
            ])
        )

        let status = EnvironmentStatus.evaluate(failed, projectName: "shop")

        #expect(status.level == .down)
        #expect(status.label == "Down")
        #expect(status.issues.map(\.title) == ["worker isn't running in production"])
    }

    /// Only visitors being unable to reach production is the worst level.
    @Test
    func problemsThatLeaveTheSiteUpNeedAttentionButAreNotDown() {
        let web = ResourceSummary(id: "web", kind: .service, name: "web", desiredProvider: "gcp", isPublic: true)
        let worker = ResourceSummary(id: "worker", kind: .service, name: "worker", desiredProvider: "gcp", isPublic: false)
        let backgroundFailure = EnvironmentStatus.evaluate(EnvironmentSnapshot(
            name: "production", specRevision: 1, resources: [web, worker], production: true,
            observation: observation(.inSync, services: [
                ServiceObservation(name: "web", status: .running, url: appURL, customDomains: []),
                ServiceObservation(name: "worker", status: .failed, url: nil, customDomains: []),
            ]),
            publicEndpointHealth: [PublicEndpointHealth(service: "web", url: appURL, ok: true, status: 200,
                                                        latencyMs: 80, checkedAt: Date(timeIntervalSince1970: 1))]
        ), projectName: "shop")
        #expect(backgroundFailure.level == .attention)
        #expect(backgroundFailure.label == "Needs attention")
        #expect(backgroundFailure.issues.map(\.title) == ["worker isn't running in production"])

        let previewDown = EnvironmentStatus.evaluate(
            environment("preview", health: .inSync, endpointOK: false, httpStatus: 500, production: false),
            projectName: "shop"
        )
        #expect(previewDown.level == .attention)
        #expect(previewDown.issues.map(\.level) == [.attention])

        let siteDown = EnvironmentStatus.evaluate(
            environment("production", health: .inSync, endpointOK: false, httpStatus: 500, production: true),
            projectName: "shop"
        )
        #expect(siteDown.level == .down)
    }

    /// Other environments are read from the cloud without calling their address,
    /// which would wake a sleeping app.
    @Test
    func anEnvironmentReadWithoutCallingItsAddressReportsWhatTheCloudSays() {
        let status = EnvironmentStatus.evaluate(EnvironmentSnapshot(
            name: "staging", specRevision: 1,
            resources: [ResourceSummary(id: "web", kind: .service, name: "web", desiredProvider: "gcp", isPublic: true)],
            production: false,
            observation: observation(.inSync, services: [
                ServiceObservation(name: "web", status: .running, url: appURL, customDomains: []),
            ])
        ), projectName: "shop")
        #expect(status.level == .good)
        #expect(status.label == "Running")
    }

    @Test
    func aRespondingAppIsLiveWithoutClaimingItsCloudSettingsWereChecked() {
        let live = EnvironmentStatus.evaluate(
            environment("production", health: .unverified, endpointOK: true),
            projectName: "shop"
        )
        let unchecked = EnvironmentStatus.evaluate(
            environment("production", health: .unverified),
            projectName: "shop"
        )

        #expect(live.label == "Live")
        #expect(unchecked.level == .unknown)
        #expect(unchecked.label == "Not checked")
    }

    @Test
    func lastRunsCachedResultIsNeverPresentedAsCurrent() {
        let cached = snapshot([
            environment("production", health: .inSync, endpointOK: false),
        ]).markingObservationsStale()

        let status = ProjectStatus.evaluate(
            snapshot: cached,
            refreshError: nil,
            isInitialized: true
        )

        #expect(status.level == .unknown)
        #expect(status.headline == "Not checked yet")
        #expect(status.issues.isEmpty)
    }

    @Test
    func aFailedRefreshKeepsTheLastStatusAndSaysItIsOld() {
        let status = ProjectStatus.evaluate(
            snapshot: snapshot([environment("production", health: .inSync, endpointOK: true)]),
            refreshError: "Hypervibe did not start.",
            isInitialized: true
        )

        #expect(status.level == .attention)
        #expect(status.headline.contains("last known status"))
        #expect(status.issues.first?.chatPrompt == nil)
    }

    @Test
    func unreadableSettingsDoNotTurnARefreshIntoAnOutageOrAFileDeletionPrompt() {
        let saved = snapshot([environment("production", health: .inSync, endpointOK: false)])
        let error = #"/Users/example/shop/.hypervibe/spec.json does not match the project spec schema: environments.production: Unrecognized key: "domainRedirects", environments.staging.database: Unrecognized key: "appAccess", environments.staging: Unrecognized key: "recaptcha". Fix the file (or delete it to fall back to the local spec) and retry."#
        #expect(ProjectStatus.refreshDiagnostic(error).contains("domainRedirects"))
        #expect(!ProjectStatus.refreshDiagnostic(error).contains("delete"))
        for previous in [saved, nil] {
            let status = ProjectStatus.evaluate(snapshot: previous, refreshError: error, isInitialized: true)
            #expect(status.level == .attention)
            #expect(status.headline == "Can’t read project settings")
            #expect(status.detail?.contains("version") == true)
            let visible = ([status.headline, status.detail ?? ""] + status.issues.map(\.title)).joined()
            #expect(!visible.contains("/Users/"))
            #expect(!visible.contains("delete"))
            #expect(!visible.contains("Unrecognized key"))
        }
    }

    @Test
    func malformedJSONAndAnOldAppHaveDifferentNextSteps() {
        let json = ".hypervibe/spec.json is not valid JSON. Fix the file (or intentionally delete it to fall back to the local spec) and retry."
        let status = ProjectStatus.evaluate(snapshot: nil, refreshError: json, isInitialized: true)
        #expect(status.detail?.contains("JSON syntax") == true)
        #expect(ProjectStatus.refreshDiagnostic(json) == ".hypervibe/spec.json is not valid JSON.")
        let update = ProjectStatus.evaluate(
            snapshot: nil, refreshError: HypervibeClientError.appOlderThanData.errorDescription, isInitialized: true
        )
        #expect(update.headline == "Update Hypervibe")
    }

    @Test
    func menuPrefersPrimaryAndOnlyShowsCurrentChecks() {
        let preview = environment("preview", health: .inSync, endpointOK: false, production: false)
        let live = environment("live", health: .inSync, endpointOK: true, production: true)
        let primary = environment("blue", health: .inSync, endpointOK: true, isPrimary: true)
        let project = snapshot([preview, live, primary])
        #expect(project.orderedEnvironments.map(\.name) == ["blue", "live", "preview"])
        #expect(primary.appCheck?.latencyMs == 80)
        #expect(preview.appCheck == nil)
        #expect(project.markingObservationsStale().orderedEnvironments.first?.appCheck == nil)
        for environment in project.environments {
            let state = EnvironmentStatus.evaluate(environment, projectName: "shop", refreshFailed: true)
            #expect(state.level == .unknown)
            #expect(state.label == "Unknown")
            #expect(state.issues.isEmpty)
        }
    }

    @Test
    func blockedAccessAndUndeployedAppsAreNamedPlainly() {
        let blocked = EnvironmentSnapshot(
            name: "production",
            specRevision: 1,
            resources: [],
            observation: observation(.blocked, blockedProviders: ["gcp"])
        )
        let empty = EnvironmentSnapshot(
            name: "production",
            specRevision: 1,
            resources: [],
            observation: observation(.inSync, services: [
                ServiceObservation(name: "web", status: .empty, url: nil, customDomains: []),
            ])
        )

        #expect(EnvironmentStatus.evaluate(blocked, projectName: "shop").label == "Needs access")
        #expect(evaluate([empty]).headline == "Not deployed yet")
        #expect(
            ProjectStatus.evaluate(snapshot: nil, refreshError: nil, isInitialized: false)
                .headline == "Ready for chat"
        )
    }

    @Test
    func switchingEnvironmentsKeepsTheNotificationBaselineButNeverShowsOldHealth() throws {
        let up = snapshot([environment("public", health: .inSync, endpointOK: true)])
        let down = snapshot([environment("public", health: .inSync, endpointOK: false)])
        var staging = snapshot([
            EnvironmentSnapshot(name: "public", specRevision: 1, resources: [], observation: nil),
            environment("staging", health: .inSync, endpointOK: false),
        ])
        staging.preserveNotificationBaseline(from: up)
        #expect(StatusChanges.notices(previous: up, current: staging).isEmpty)
        let saved = try JSONEncoder().encode(staging)
        let cached = try JSONDecoder().decode(ProjectSnapshot.self, from: saved).markingObservationsStale()
        #expect(cached.selectedEnvironment("public")?.publicEndpointHealth == nil)
        #expect(StatusChanges.notices(previous: cached, current: down).map(\.title) == ["shop is down"])
        #expect(StatusChanges.notices(previous: down, current: down).isEmpty)
        staging.preserveNotificationBaseline(from: down)
        #expect(StatusChanges.notices(previous: staging, current: up).map(\.title) == ["shop is back up"])
    }

    @Test
    func noticesFireOnlyWhenAnAppGoesDownOrComesBack() {
        let up = snapshot([environment("production", health: .inSync, endpointOK: true)])
        let down = snapshot([environment("production", health: .inSync, endpointOK: false)])

        #expect(StatusChanges.notices(previous: nil, current: down).isEmpty)
        #expect(StatusChanges.notices(previous: up, current: up).isEmpty)
        #expect(StatusChanges.notices(previous: down, current: down).isEmpty)
        #expect(StatusChanges.notices(previous: up, current: down).map(\.title) == ["shop is down"])
        #expect(StatusChanges.notices(previous: down, current: up).map(\.title) == ["shop is back up"])
        // A stale cached result from the last launch is still a valid baseline.
        #expect(
            StatusChanges.notices(previous: up.markingObservationsStale(), current: down).count == 1
        )
    }

    @Test
    func aRunningAppWithWaitingChangesSaysBothOnceAndNamesEachChange() {
        let running = environment("production", health: .drifted, endpointOK: true, url: appURL, drift: [
            DriftedResource(kind: "storage", name: "documents", actionType: "update", provider: "railway",
                reason: "Backups are declared but not scheduled.", fields: ["env:S3_BUCKET"]),
            DriftedResource(kind: "storage", name: "documents", actionType: "update", provider: "railway",
                reason: "CORS rules differ.", fields: ["cors"]),
            DriftedResource(kind: "service", name: "old-worker", actionType: "destroy", provider: "railway"),
        ], driftCount: 4)
        let summary = EnvironmentSummary.evaluate(running, projectName: "shop")

        #expect(summary.level == .good)
        #expect(summary.headline == "Your app is running")
        #expect(summary.appURL == appURL)
        #expect(summary.issues.map(\.title) == ["4 changes are waiting in production"])
        #expect(!summary.headlineStatesTheIssue)
        #expect(summary.changes == [
            WaitingChange(title: "Update documents", actionType: "update", kind: "storage", provider: "railway",
                reasons: ["Backups are declared but not scheduled.", "CORS rules differ."],
                settings: ["S3_BUCKET", "cors"]),
            WaitingChange(title: "Remove old-worker", actionType: "destroy", kind: "service", provider: "railway",
                reasons: [], settings: []),
        ])
        // Hypervibe counted one change it did not name; say so instead of hiding it.
        #expect(summary.unnamedChangeCount == 1)
    }

    @Test
    func anEnvironmentSummaryNeverRepeatsItsHeadlineAsARow() {
        let waiting = EnvironmentSummary.evaluate(environment("staging", health: .drifted), projectName: "shop")
        #expect(waiting.level == .attention)
        #expect(waiting.headline == "2 changes are waiting in staging")
        #expect(waiting.headlineStatesTheIssue)
        // A snapshot cached by an older build has the count but no names.
        #expect(waiting.changes.isEmpty)
        #expect(waiting.unnamedChangeCount == 2)

        let down = EnvironmentSummary.evaluate(
            environment("production", health: .drifted, endpointOK: false, httpStatus: 503),
            projectName: "shop"
        )
        #expect(down.level == .down)
        #expect(down.headline == "1 service is down")
        #expect(down.issues.map(\.level) == [.down, .attention])
        #expect(!down.headlineStatesTheIssue)

        let fine = EnvironmentSummary.evaluate(environment("production", health: .inSync), projectName: "shop")
        #expect(fine.headline == "Up to date")
        #expect(fine.issues.isEmpty && fine.changes.isEmpty && fine.unnamedChangeCount == 0)
    }

    @Test
    func aStaleAnswerIsNotReportedAsRunning() {
        let cached = snapshot([environment("production", health: .inSync, endpointOK: true)])
            .markingObservationsStale().environments[0]
        let summary = EnvironmentSummary.evaluate(cached, projectName: "shop")
        #expect(summary.level == .unknown)
        #expect(summary.headline == "Not checked yet")
    }

    @Test
    func savedConnectionsAreSortedByWhetherThisProjectCouldUseThem() {
        func saved(_ provider: String, _ scope: String) -> ConnectionSummary {
            ConnectionSummary(provider: provider, scope: scope, status: .verified, lastVerifiedAt: nil)
        }
        let repository = ConnectionNeed(provider: "github", scope: "acme/shop", status: .verified)
        #expect(repository.mayUse(saved("github", "Acme/Shop")))
        #expect(repository.mayUse(saved("github", "global")))
        #expect(!repository.mayUse(saved("github", "acme/other")))
        #expect(!repository.mayUse(saved("sendgrid", "acme/shop")))

        let domain = ConnectionNeed(provider: "cloudflare", scope: "app.example.com", status: .missing)
        #expect(domain.mayUse(saved("cloudflare", "example.com")))
        #expect(!domain.mayUse(saved("cloudflare", "notexample.com")))

        let hosting = ConnectionNeed(provider: "railway", status: .verified)
        #expect(hosting.mayUse(saved("railway", "any-workspace")))
    }

    @Test
    func resourcesAreListedWithTheAppFirstAndPlumbingLast() {
        func resource(_ kind: ResourceKind, _ name: String, workload: String? = nil) -> ResourceSummary {
            ResourceSummary(id: "\(kind.rawValue):\(name)", kind: kind, name: name, desiredProvider: "railway", workloadKind: workload)
        }
        let environment = EnvironmentSnapshot(name: "production", specRevision: 1, resources: [
            resource(.service, "cron", workload: "cron"),
            resource(.service, "web", workload: "web"),
            resource(.service, "worker", workload: "worker"),
            resource(.database, "database"),
            resource(.storage, "documents"),
            resource(.domain, "example.com"),
            resource(.ci, "deploy"),
            resource(.service, "api", workload: "web"),
        ], observation: nil)
        #expect(environment.resourcesByImportance.map(\.name)
            == ["web", "api", "worker", "cron", "database", "documents", "example.com", "deploy"])
    }

    @Test
    func failingTestsFlagTheProjectUntilTheSameSuitePassesWithoutChangingWebHealth() throws {
        let web = environment("production", health: .inSync, endpointOK: true)
        let live = snapshot([web])
        func run(_ status: RecentRunStatus, afterFailure: Bool = false, current: Bool = true) -> ProjectActivity.TestRun {
            .init(id: 10, workflow: "unit-tests", url: appURL, date: live.generatedAt, status: status,
                  current: current, previousFailure: afterFailure ? .init(url: appURL, date: live.generatedAt) : nil)
        }
        let passed = ProjectActivity.TestRun(id: 11, workflow: "integration-tests", url: appURL,
            date: live.generatedAt, status: .succeeded, current: true, previousFailure: nil)
        var activity = ProjectActivity()
        for issue in [run(.failed), run(.blocked), run(.running, afterFailure: true),
                      run(.pending, afterFailure: true), run(.cancelled, afterFailure: true), run(.failed, current: false)] {
            activity.tests = [.init(title: "Tests on main", runs: [passed, issue])]
            #expect(activity.tests?.first?.summary == issue)
            #expect(AggregateHealth.needsAttention(snapshots: [live], hasRefreshFailure: false, activity: [projectID: activity]))
            let status = ProjectStatus.evaluate(snapshot: live, refreshError: nil, isInitialized: true, tests: activity.tests)
            #expect(status.level == .attention)
            #expect(status.issues.map(\.id) == ["github-tests"])
        }
        #expect(EnvironmentStatus.evaluate(web, projectName: "shop").level == .good)
        let fixed = run(.succeeded, afterFailure: true)
        activity.tests = [.init(title: "Tests on main", runs: [passed, fixed])]
        #expect(activity.tests?.first?.summary == fixed)
        #expect(!AggregateHealth.needsAttention(snapshots: [live], hasRefreshFailure: false, activity: [projectID: activity]))
        for incomplete in [run(.running), run(.pending), run(.cancelled), run(.unknown), run(.succeeded, current: false)] {
            activity.tests = [.init(title: "Tests on main", runs: [passed, incomplete])]
            #expect(activity.tests?.first?.summary == incomplete)
            #expect(incomplete.indicator != .succeeded)
            #expect(!incomplete.needsAttention)
        }
    }

    private func evaluate(_ environments: [EnvironmentSnapshot]) -> ProjectStatus {
        ProjectStatus.evaluate(
            snapshot: snapshot(environments),
            refreshError: nil,
            isInitialized: true
        )
    }

    private func snapshot(_ environments: [EnvironmentSnapshot]) -> ProjectSnapshot {
        ProjectSnapshot(
            projectID: projectID,
            projectName: "shop",
            generatedAt: Date(timeIntervalSince1970: 1),
            environments: environments,
            recentRuns: []
        )
    }

    private func environment(
        _ name: String,
        health: EnvironmentHealth,
        endpointOK: Bool? = nil,
        httpStatus: Int? = nil,
        url: URL? = nil,
        production: Bool? = nil,
        isPrimary: Bool = false,
        drift: [DriftedResource]? = nil,
        driftCount: Int? = nil
    ) -> EnvironmentSnapshot {
        let address = url ?? URL(string: "https://\(name).example.com")!
        return EnvironmentSnapshot(
            name: name,
            specRevision: 1,
            resources: [
                ResourceSummary(id: "service:web", kind: .service, name: "web", desiredProvider: "gcp"),
            ],
            production: production,
            isPrimary: isPrimary,
            observation: observation(health, services: endpointOK == nil ? nil : [
                ServiceObservation(name: "web", status: .running, url: address, customDomains: []),
            ], driftCount: driftCount ?? (health == .drifted ? 2 : 0), drift: drift),
            publicEndpointHealth: endpointOK.map {
                [PublicEndpointHealth(
                    service: "web",
                    url: address,
                    ok: $0,
                    status: httpStatus,
                    latencyMs: 80,
                    checkedAt: Date(timeIntervalSince1970: 1)
                )]
            }
        )
    }

    private func observation(
        _ health: EnvironmentHealth,
        services: [ServiceObservation]? = nil,
        blockedProviders: [String] = [],
        driftCount: Int = 0,
        drift: [DriftedResource]? = nil
    ) -> ObservationSummary {
        ObservationSummary(
            health: health,
            verified: health != .unverified,
            driftCount: driftCount,
            unmanagedCount: 0,
            blockedProviders: blockedProviders,
            latestAttemptAt: Date(timeIntervalSince1970: 1),
            latestSuccessfulAt: Date(timeIntervalSince1970: 1),
            services: services,
            driftedResources: drift
        )
    }
}
