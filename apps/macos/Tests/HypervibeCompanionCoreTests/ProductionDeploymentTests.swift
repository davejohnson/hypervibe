import Foundation
import MCP
import Testing
@testable import HypervibeCompanionCore

@Suite
struct ProductionDeploymentTests {
    @Test
    func productionTargetsComeFromTheSpecAndOlderCachesKeepTheirRoleUnknown() throws {
        let data = Data(#"""
        {"ok":true,"data":{"project":{"name":"sample"},"revision":7,"spec":{
          "primaryEnvironment":"blue",
          "environments":{
            "blue":{"production":true,"hosting":{"provider":"gcp"}},
            "product-review":{"production":false,"hosting":{"provider":"gcp"},"deploy":{"strategy":"manual","promoteFrom":"blue"}},
            "production":{"hosting":{"provider":"gcp"}}
          }}}}
        """#.utf8)
        let environments = try HypervibeResponseMapper.decodeTopology(data).environments
        #expect(environments.filter(\.isProductionTarget).map(\.name) == ["blue"])
        let cached = try JSONDecoder().decode(EnvironmentSnapshot.self, from: Data(
            #"{"name":"production","specRevision":1,"resources":[],"deploymentKnown":true}"#.utf8
        ))
        #expect(!cached.isProductionTarget)
    }

    @Test
    func reviewedDefinitionSelectionDoesNotGuessAcrossAmbiguousMatches() {
        let definitions = [
            CIDefinitionSummary(
                id: "prod-a",
                name: "Deploy production A",
                path: "deploy-production-a.yml",
                state: "active"
            ),
            CIDefinitionSummary(
                id: "prod-b",
                name: "Deploy production B",
                path: "deploy-production-b.yml",
                state: "active"
            ),
        ]
        let preparation = ProductionDeploymentPreparation(
            mechanism: .managedCI,
            environment: "production",
            specRevision: 1,
            branch: "main",
            definitions: definitions
        )

        #expect(preparation.suggestedDefinitionID() == nil)
    }

    @Test
    func aSimilarEnvironmentWorkflowCannotBeSuggestedOrLoseItsEnvironmentInput() throws {
        let preview = CIDefinitionSummary(
            id: "102", name: "Deploy production preview", path: ".github/workflows/deploy-production-preview.yml", state: "active"
        )
        let release = ProductionDeploymentPreparation(
            mechanism: .managedCI, environment: "production", specRevision: 2, branch: "main", definitions: [preview]
        )
        #expect(release.eligibleDefinitions.isEmpty)
        #expect(!preview.isExplicitlyScoped(to: "production"))
    }

    @Test
    func generatedWorkflowUsesTheRecordedHostingProviderAndExactEnvironment() {
        let definition = CIDefinitionSummary(id: "12", name: "Deploy app", path: ".github/workflows/deploy-gcp-blue.yml", state: "active")
        #expect(definition.isExplicitlyScoped(to: "blue", hostingProvider: "gcp"))
        #expect(!definition.isExplicitlyScoped(to: "blue", hostingProvider: "aws"))
        #expect(!definition.isExplicitlyScoped(to: "blu", hostingProvider: "gcp"))
    }

    @Test
    func reviewedDefinitionSelectionPrefersTheExactEnvironmentCandidate() {
        let preparation = ProductionDeploymentPreparation(
            mechanism: .managedCI,
            environment: "production",
            specRevision: 1,
            branch: "main",
            definitions: [
                CIDefinitionSummary(
                    id: "staging",
                    name: "Deploy staging",
                    path: "deploy-staging.yml",
                    state: "active"
                ),
                CIDefinitionSummary(
                    id: "production",
                    name: "Deploy production",
                    path: "deploy-production.yml",
                    state: "active"
                ),
            ]
        )

        #expect(preparation.suggestedDefinitionID() == "production")
    }

    @Test
    func reviewedDefinitionSelectionRejectsUnrelatedOrInactiveDefinitions() {
        let preparation = ProductionDeploymentPreparation(
            mechanism: .managedCI,
            environment: "production",
            specRevision: 1,
            branch: "main",
            definitions: [
                CIDefinitionSummary(
                    id: "staging",
                    name: "Deploy staging",
                    path: "deploy-staging.yml",
                    state: "active"
                ),
                CIDefinitionSummary(
                    id: "production-old",
                    name: "Deploy production old",
                    path: "deploy-production-old.yml",
                    state: "disabled_manually"
                ),
            ]
        )

        #expect(preparation.eligibleDefinitions.isEmpty)
        #expect(preparation.suggestedDefinitionID() == nil)
    }

    @Test
    func ciDefinitionCatalogNormalizesCanonicalAndLegacyIdentifiers() throws {
        let canonical = Data(
            """
            {
              "ok": true,
              "data": {
                "ciProvider": "github-actions",
                "definitions": [{
                  "id": "deploy.yml",
                  "name": "Deploy environments",
                  "path": ".github/workflows/deploy.yml",
                  "state": "active"
                }]
              }
            }
            """.utf8
        )
        let legacy = Data(
            """
            {
              "ok": true,
              "data": {
                "repository": "owner/example",
                "definitions": [{
                  "id": 42,
                  "name": "Deploy production",
                  "path": ".github/workflows/deploy-production.yml",
                  "state": "active"
                }]
              }
            }
            """.utf8
        )

        let canonicalCatalog = try HypervibeResponseMapper.decodeCIDefinitionCatalog(
            canonical
        )
        let legacyCatalog = try HypervibeResponseMapper.decodeCIDefinitionCatalog(legacy)

        #expect(canonicalCatalog.usesCanonicalBindings)
        #expect(canonicalCatalog.definitions.first?.id == "deploy.yml")
        #expect(!legacyCatalog.usesCanonicalBindings)
        #expect(legacyCatalog.definitions.first?.id == "42")
    }

    @Test
    func deploymentReceiptsKeepOnlySafeRunAndPlanIdentity() throws {
        let direct = Data(
            """
            {
              "ok": true,
              "data": {
                "status": "succeeded",
                "message": "Deployment completed for 2 services",
                "planId": "plan-1",
                "applyRunId": "apply-1",
                "runId": "deploy-1",
                "primaryUrl": "https://example.com"
              }
            }
            """.utf8
        )
        let ci = Data(
            """
            {
              "ok": true,
              "data": {
                "ciProvider": "github-actions",
                "run": {
                  "id": 99,
                  "phase": "queued",
                  "webUrl": "https://example.com/runs/99"
                }
              }
            }
            """.utf8
        )

        let directResult = try HypervibeResponseMapper.decodeDirectDeployment(direct)
        let ciResult = try HypervibeResponseMapper.decodeCIDeployment(ci)

        #expect(directResult.status == "succeeded")
        #expect(directResult.planID == "plan-1")
        #expect(directResult.applyRunID == "apply-1")
        #expect(directResult.webURL?.host() == "example.com")
        #expect(ciResult.status == "queued")
        #expect(ciResult.runID == "99")
        #expect(ciResult.webURL?.path == "/runs/99")
    }

    @Test
    func directDeploymentArgumentsAlwaysConfirmTheProtectedEnvironment() {
        let arguments = HypervibeMCPClient.directDeploymentArguments(
            projectName: "example",
            environment: "production"
        )

        #expect(arguments["project"]?.stringValue == "example")
        #expect(arguments["env"]?.stringValue == "production")
        #expect(arguments["confirm"]?.boolValue == true)
    }

    @Test
    func canonicalSharedCIDefinitionCarriesExactShaAndEnvironment() throws {
        let sha = String(repeating: "a", count: 40)
        let definition = CIDefinitionSummary(
            id: "deploy.yml",
            name: "Deploy environments",
            path: ".github/workflows/deploy.yml",
            state: "active"
        )
        let preparation = ProductionDeploymentPreparation(
            mechanism: .managedCI,
            environment: "production",
            specRevision: 1,
            branch: "main",
            definitions: [definition],
            requiresExactRefSHA: true
        )

        let arguments = HypervibeMCPClient.ciDeploymentArguments(
            projectName: "example",
            environment: "production",
            preparation: preparation,
            definition: definition,
            commitSHA: sha
        )
        let inputs = try #require(arguments["inputs"]?.objectValue)

        #expect(arguments["definition"]?.stringValue == "deploy.yml")
        #expect(arguments["ref"]?.stringValue == "main")
        #expect(arguments["sha"]?.stringValue == sha)
        #expect(inputs["commit_sha"]?.stringValue == sha)
        #expect(inputs["environment"]?.stringValue == "production")
    }

    @Test
    func environmentScopedLegacyDefinitionDoesNotInventExtraAuthority() throws {
        let sha = String(repeating: "b", count: 40)
        let definition = CIDefinitionSummary(
            id: "deploy-production.yml",
            name: "Deploy production",
            path: ".github/workflows/deploy-production.yml",
            state: "active"
        )
        let preparation = ProductionDeploymentPreparation(
            mechanism: .managedCI,
            environment: "production",
            specRevision: 1,
            branch: "main",
            definitions: [definition],
            requiresExactRefSHA: false
        )

        let arguments = HypervibeMCPClient.ciDeploymentArguments(
            projectName: "example",
            environment: "production",
            preparation: preparation,
            definition: definition,
            commitSHA: sha
        )
        let inputs = try #require(arguments["inputs"]?.objectValue)

        #expect(arguments["sha"] == nil)
        #expect(inputs["commit_sha"]?.stringValue == sha)
        #expect(inputs["environment"] == nil)
    }
}
