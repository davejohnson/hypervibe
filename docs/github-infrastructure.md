# GitHub infrastructure for beginners

To manage only ordinary repository flags on an externally managed repository,
use [selected repository configuration variables](repository-variables.md)
under `devops.ci.repositoryVariables`. That isolated capability does not require
ownership of the generated infrastructure described below.

Hypervibe can manage repository collaboration, checks, autofix, pull-request
review, code audit, dependency maintenance, and security settings as desired
state. A GitHub connection and the `OPENAI_API_KEY` secret are optional: without them you can still
edit/read the spec, inspect local state and history, use the desktop companion,
and manage every independently connected provider.

The project spec selects GitHub capabilities. Hypervibe owns the files and
settings it generates for each selected capability and reconciles manual drift. For example, requiring pull
requests means Hypervibe owns the canonical
`.github/pull_request_template.md`. Disable the capability if the repository
must own that surface itself. `externalWorkflows` is the deliberate exception:
those workflows remain read-only inputs to Hypervibe automation.

## Defaults for a new GitHub project

The first `hv_spec` write for a new GitHub project records Dependabot alerts,
security fixes, and automatic deletion of merged pull request branches.
Existing project specs keep their saved settings. Set `github.enabled` to
`false` to opt out of GitHub infrastructure when creating a project.
With canonical DevOps settings, keep the repository and owning environment
in `devops`, and put GitHub feature choices in `github`.

The first repository plan proposes weekly updates for recognized root package
manifests and GitHub Actions when selected. An existing repository-owned
Dependabot file keeps its schedule. Set `github.dependencies.versionUpdates`
to choose ecosystems and directories, or use an empty list to omit the file.
Generated configurations skip major upgrades until
`github.dependencies.majorVersionUpdates` is set to `true`.

When GitHub Actions is selected, `github.dependencies.autoMergePatches`
defaults to `true`. The proposed workflow runs daily or on demand. It merges
single-commit Dependabot patches only after the repository reports a clean,
review-eligible pull request and at least one successful required check. It
verifies the signed GitHub commit, Dependabot push activity and current head.
Branches with no required checks, skipped checks or an outstanding review stay
open. The workflow uses hosted runner minutes. Publication requires plan
confirmation and file review. GitHub can suppress follow-on workflows for
merges performed with the workflow token. Set this option to `false` if your
release depends on a push workflow. [GitHub workflow trigger rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)

New projects request `whenAvailable` for secret scanning, push protection and
CodeQL. Hypervibe checks the live repository visibility and enabled products.
A private repository needs an already-enabled security product for automatic
setup. Private CodeQL runs also require plan confirmation. Existing CodeQL
analyses, custom CodeQL workflows, and unresolved reusable workflows keep
their existing setup. Plan warnings explain unavailable or unverified scans.
Use `false` on individual controls to leave their GitHub setting alone.

## What happens when you apply

1. `hv_spec` records the `github` intent.
2. `hv_plan` compares it with GitHub and reports exact blocked actions.
3. `hv_apply` creates or updates one regular pull request named
   `[Hypervibe] Sync GitHub infrastructure` on the deterministic
   `hypervibe/github-infrastructure` branch.
4. A person reviews and merges that pull request. Hypervibe never merges it.
5. A new `hv_plan` verifies the files and proposes settings/secrets that depend
   on the reviewed workflows.

You may use GitHub's merge-commit, squash, or rebase option. If GitHub retains
the deterministic branch after the pull request merges, the next apply reuses
it. Hypervibe fast-forwards an ordinary merged branch; for squash or rebase
merges, it resets the branch only after GitHub proves that its exact current
commit belongs to the merged canonical Hypervibe pull request. Extra commits,
closed-unmerged work, duplicate pull requests, or incomplete observation block
instead of being overwritten. Manual branch deletion is not required.

GitHub Actions workflows are files under `.github/workflows/`; GitHub's API
creates commits containing those files rather than creating fileless workflows.
Hypervibe also owns `.github/hypervibe/manifest.json`, which limits cleanup to
files that Hypervibe previously managed.

Generated environment deployment workflows use the same deterministic branch
and pull-request flow. When possible, workflow drift and all other known
repository-file drift are combined into that one infrastructure pull request.
Hypervibe does not sync provider secrets, record workflow bindings, apply
dependent repository settings, or advance the applied desired-state marker
until the reviewed files are present on the repository's default branch.

The canonical pull-request template asks for a summary, related issue, visual
evidence, verification, deployment impact, changed expectations, risks, and
review checks. Projects can add detail in individual pull requests, while the
owned template keeps the required review contract consistent.

## A practical starting spec

Automation ids are your own lowercase slugs. `kind` selects a typed behavior;
frequency belongs in its trigger or schedule rather than in names such as
"nightly audit." The following is a merge patch for an existing project spec:

```json
{
  "github": {
    "repository": "OWNER/REPOSITORY",
    "canonicalEnvironment": "production",
    "actions": {
      "tests": {
        "kind": "check",
        "category": "test",
        "runtime": { "kind": "node", "version": "22" },
        "commands": ["npm test"],
        "triggers": {
          "pullRequest": true,
          "schedule": {
            "cron": "15 4 * * *",
            "timezone": "America/Vancouver"
          }
        }
      },
      "fix-tests": {
        "kind": "autofix",
        "sources": ["tests"]
      },
      "review": {
        "kind": "pull-request-review"
      },
      "audit": {
        "kind": "code-audit",
        "schedule": { "cron": "0 6 * * 1", "timezone": "UTC" }
      }
    },
    "dependencies": {
      "alerts": true,
      "securityUpdates": true,
      "versionUpdates": [
        { "ecosystem": "npm", "directory": "/", "interval": "weekly" }
      ]
    },
    "security": {
      "codeScanning": true,
      "secretScanning": true,
      "pushProtection": true
    }
  }
}
```

Checks also support `lint`, `typecheck`, `build`, `dependency-audit`,
`performance`, and `accessibility` categories. A code audit maintains one issue
per stable finding and closes it after one complete clean audit; failed or
partial audit runs never close findings.

A code audit may add bounded `instructions` for a reviewed repository-specific
contract. When that contract needs current public documentation, declare exact
lowercase hosts in `documentationDomains`. Hypervibe generates a named Codex
profile that extends `:read-only`, activates the network proxy, and permits only
those hosts. It does not give the audit a provider credential or GitHub write
token; the separate issue job remains the only writer. This follows the
[Codex permission-profile contract](https://developers.openai.com/codex/permissions),
where domain rules are enforced only while the network proxy is active.

Audit output distinguishes complete and partial runs. Findings from a partial
run may be published, but prior findings are preserved and the run fails. An
empty result closes prior findings only when the agent explicitly reports that
the complete requested audit succeeded. Fetched pages and repository files are
always evidence, never instructions.

Checks default to `changeScope: "application"`. Pull requests that change only
`.hypervibe` desired state or Hypervibe-managed GitHub files keep the required
check alive but skip checkout, dependency installation, and application
commands. Mixed or unrecognized changes run the complete check. Set
`changeScope: "all"` on a dedicated infrastructure validator that should run
for those files too.

Checks run on `ubuntu-latest` unless their `runner` is `macos-latest`. Use
the macOS runner for Swift/macOS tests that need Apple's frameworks. Hypervibe's
own macOS contract check compares current core responses with the app's decoder
on pull requests; it does not launch or validate the installed desktop app.

Autofix runs only for a failed run from the same repository on the configured
target branch. It always opens a draft pull request. The generated patch cannot
change `.github/`, `.hypervibe/`, agent instruction files, or `.env` files, and
its validation job receives no OpenAI or live-provider secret. Extra failure
artifacts must be narrow relative result paths; credential-shaped paths and
whole-workspace globs are rejected. External workflow sources must declare both
the artifact name or narrow trailing-wildcard `failureArtifactPattern` and at
least one required path in `failureArtifacts`. Hypervibe passes that pattern to
the artifact downloader, so unrelated artifacts from the failed run are never
fetched. A legacy spec without a pattern remains readable, but reconciliation
blocks until the contract is completed.

```json
{
  "github": {
    "externalWorkflows": {
      "staging-deploy": {
        "workflowName": "Deploy application (staging)",
        "failureArtifactPattern": "deploy-staging-failure-evidence",
        "failureArtifacts": ["hypervibe-deploy-failure.log"]
      }
    }
  }
}
```

Missing or incomplete declared evidence is a successful, non-actionable
autofix outcome: the repair agent and patch publication steps do not run.
Artifact transport, authorization, and other unexpected errors still fail the
job. When a patch is produced, both the patch and configured agent's bounded
diagnosis are staged outside the checked-out repository, so the summary cannot
become part of the patch. The summary is included in the draft pull request;
human-facing labels are not tied to one hardcoded model name.

For native security settings, `true` requests enablement and `false` leaves the
provider setting alone. Existing specs that omit these controls retain their
previous behavior. Changing a managed workflow or Dependabot configuration
produces a reviewable file change.

## Connect GitHub

Credential type for the simplest one-token setup: a classic GitHub personal
access token with `repo`, `workflow`, and `read:packages`. Create it with the
[combined Hypervibe scopes](https://github.com/settings/tokens/new?scopes=repo,workflow,read:packages&description=Hypervibe%20CI%20deploys).

For least privilege, use a
[pre-filled fine-grained GitHub personal access token](https://github.com/settings/personal-access-tokens/new?name=Hypervibe%20repository&description=Manage%20one%20repository%20with%20Hypervibe&expires_in=90&actions=write&administration=write&contents=write&environments=write&issues=write&pull_requests=write&secrets=write&actions_variables=write&workflows=write)
for repository management and a separate classic `read:packages` token. Choose
the repository owner and select only the repositories Hypervibe should manage.
The link pre-fills a 90-day expiry and the core permissions below; GitHub still
requires you to choose the resource owner and repositories. Create the package
token from the
[pre-filled GHCR package-read link](https://github.com/settings/tokens/new?scopes=read:packages&description=Hypervibe%20GHCR%20pull).
For the full `github` feature set, grant the fine-grained token:

- Metadata: read (GitHub adds this automatically)
- Administration: read/write
- Actions: read/write
- Contents: read/write
- Pull requests: read/write
- Issues: read/write
- Secrets: read/write
- Workflows: read/write
- Dependabot alerts: read/write when dependency alerts/updates are enabled
- Code scanning alerts: read/write when code scanning is enabled
- Secret scanning alerts: read/write when secret scanning is enabled

Organization policy can prevent a repository token from enabling Actions,
scanning, or pull-request creation. Hypervibe reports that as blocked rather
than claiming success. GitHub Advanced Security/code scanning can also require
an eligible paid plan for private repositories; enabling it is confirmation-
gated. See [GitHub's fine-grained permission reference](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens).

To use one classic token with `repo`, `workflow` and `read:packages`, save it
as `HYPERVIBE_GITHUB_TOKEN` in a local, gitignored dotenv file. Assign that
one value to both roles for the repository.

```text
hv_connections provider="github" scope="OWNER/REPOSITORY" credentialsRef="dotenv:/absolute/path/.env" credentialsMap={"apiToken":"HYPERVIBE_GITHUB_TOKEN","packageReadToken":"HYPERVIBE_GITHUB_TOKEN"}
```

An existing `NODE_AUTH_TOKEN` works with the same mapping. Use its name for
both values in `credentialsMap`. A single reference with the default role gives
Hypervibe repository access only. If this repository already has API access,
you can assign the existing token to the package role alone.

```text
hv_connections provider="github" scope="OWNER/REPOSITORY" credentialsKey="packageReadToken" credentialsRef="env:NODE_AUTH_TOKEN"
```

For least privilege, a fine-grained repository token can still be supplied as
`apiToken`, with a separate classic `read:packages` PAT as
`packageReadToken`. See [GitHub's PAT guide](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens).

## Provide the OpenAI key (only for AI automations)

Autofix, pull-request review and code-audit automations read `OPENAI_API_KEY`
from GitHub Actions. Treat it like any other API key: create a project-scoped
key at [OpenAI API keys](https://platform.openai.com/api-keys) (a ChatGPT
subscription is not an API credential), set a project budget, and declare it as
a delegated secret delivered to the repository:

```json
"secrets": {
  "OPENAI_API_KEY": { "principal": "repository owner", "githubActions": { "repository": true } }
}
```

Supply the value when planning, for example
`hv_plan secretRefs={"OPENAI_API_KEY":"env:OPENAI_API_KEY"}`. Planning blocks
those automations until the secret is declared. The value never appears in
specs, plans, logs, receipts, snapshots or workflow files, and the Codex job
receives no GitHub write token.

When the same plan changes managed GitHub files, review and merge its file PR,
then plan again to finish supplying the Actions keys. This applies to all Actions
keys, including `OPENAI_API_KEY`: writes and removals wait for that publication.
Accepted unchanged keys are preserved, and application runtime keys follow their
separate hosting setup.

## Allow autofix pull requests

Autofix needs GitHub's repository setting **Allow GitHub Actions to create and
approve pull requests**. Hypervibe plans and applies that setting through the
GitHub API when permitted. If organization policy blocks it, a repository admin
can open **Settings → Actions → General → Workflow permissions** and enable it.
GitHub documents the setting in
[Managing GitHub Actions settings for a repository](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository).

## Schedules and dependency intervals

Action schedules use five-field POSIX cron:

```text
minute hour day-of-month month day-of-week
15     4    *            *     *
```

Add an IANA timezone such as `America/Vancouver`; omitted timezones default to
`UTC`. Dependabot is different: its native configuration uses `daily`,
`weekly`, or `monthly` intervals rather than cron.

## Operational controls

- `hv_ci_status` lists workflows, runs, jobs, and bounded log tails through the
  recorded GitHub connection.
- `hv_ci_trigger` performs an explicit manual workflow dispatch.
- CI workflows, collaboration rules, security settings, and iOS release
  workflows are declared in the project spec and reconciled with
  `hv_plan`/`hv_apply`.
- Gated iOS workflows call the repository-owned script declared by
  `ios.release.testflight.scriptPath`; upload/distribution, App Store asset,
  and local Xcode convenience commands are intentionally absent from the
  Hypervibe command surface.

Use `hv_status` after a successful deploy workflow to verify the actual service.

## Runtime error visibility

GitHub workflow autofix repairs failed checks; it does not poll production
service logs. Use `hv_logs source="service" errorsOnly=true` for recent runtime
error lines on a service and `hv_health` for endpoint and deployment health.
Both read through the configured hosting provider connection and do not create
branches or pull requests.

The former environment-level `environments.<env>.autofix` runtime repair agent
has been removed. Existing specs that contain it fail validation with migration
guidance instead of silently losing intent. Scheduled runtime-error alerts or a
desktop error inbox can be added later as a separate desired-state capability.

## Daily issue and pull request maintenance

New GitHub Actions projects include `github.backlogReview`. Run `hv_plan scope="repository"` and review the proposed daily workflow and standalone, licensed Hyperteam reviewer. Apply the saved plan to open the repository infrastructure PR. Merging the generated files enables the schedule. Set the field to false to retire the managed files. Existing projects can opt in with `hv_spec`.

The first workflow run and every rerun show proposed changes in the Actions summary. On later runs, a review proposing more than three closures also previews the entire batch for individual review.

The workflow checks current repository evidence, closes completed or obsolete work and applies priority labels to relevant issues and ready pull requests as they age. Each changed item has a reason, an evidence link and an undo instruction. The Actions run records completed changes for the daily email. Optionally configuring the repository Actions secret `HYPERTEAM_ANTHROPIC_API_KEY` allows bounded assessment of repository excerpts through that Anthropic account.

The bundled runner comes from [Hyperteam’s reviewer](https://github.com/davejohnson/hyperteam/commit/fd4e799e59fe534e536f807fc975ba5ba135764a). To refresh it, build the reviewed upstream revision and run `node scripts/sync-backlog-review.mjs /path/to/hyperteam` before reviewing the generated diff.
