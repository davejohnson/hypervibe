---
name: hypervibe-architecture
description: Plan a cloud topology or migration for an app managed by Hypervibe. Use when choosing which environments to keep, consolidating resources, changing traffic or data ownership, or comparing designs under a budget.
---

# Plan the architecture around the running app

Start with the outcome the owner wants. Identify environments by what they serve, the data they hold and their provider identities. A new environment with the desired name can still be the wrong one to keep.

For an existing app, compare the repository's desired state with Hypervibe's read-only observations. Follow a real request from its public hostname to its origin. Locate current writes, jobs, uploads and any other callers of resources the change would affect. The DNS record, a forwarding service and the underlying hosting attachment can have different owners. A successful health check confirms a response; use route evidence to identify which app responded. A copy receipt establishes what matched at its recorded time.

Show the proposed layout in the owner's terms. Say what stays, what moves, what goes away, and why. Prefer changing the serving app in place when its identity and data can be preserved. If a replacement is necessary, identify the dependency it solves. Distinguish a shared database server from shared tables or credentials. Keep the owner's cost ceiling, retention choices and acceptable downtime with the proposal. Check fixed charges and usage separately; omit an optional service that exceeds the ceiling.

Order the move around what the owner needs to keep working. For each proposed prerequisite, name what removing the resource now would break and who still needs it. Use the owner's stated tolerance for loss or downtime. An environment name alone cannot establish that tolerance. If a consequence falls outside their decision, ask about that consequence once.

For a live HTTPS hostname, establish when the destination can issue its certificate. If it requires moving visitors first and the owner needs continuity, consider a Google global external Application Load Balancer with DNS authorization. Google can issue its certificate while the old route serves traffic. Test the new address using the public hostname, then switch DNS. For several app projects, check whether they belong to the same Google Cloud organization before proposing a shared load balancer. A dedicated frontend can start in the serving app's project. [Certificate authorization](https://docs.cloud.google.com/certificate-manager/docs/domain-authorization) and [cross-project routing](https://docs.cloud.google.com/load-balancing/docs/https).

For example, an owner may want working signup tests on the new staging app and explicitly accept losing the old test inbox immediately. In that case, proceed with the approved cleanup and track a delivery test with the new app. If the same receiver also handles customer mail, verify that mail reaches its new destination before removing the receiver. Continue work that does not use it.

Verify a replacement through its intended public path when the next step depends on continuity. Decide which copy can accept writes during a data move and how new writes would survive a rollback. Retire resources in their exact provider scope. Keep or discard historical copies according to the owner's decision.

Use Hypervibe's operating skill and supported plan and apply workflow. Put app-specific consequences alongside the relevant actions in the review using the facilities available in that version. Identify any material consequence the saved review cannot represent before presenting it for approval. A different operation or a similarly named resource is not a substitute for a missing capability. Report the specific gap and continue independent work.
