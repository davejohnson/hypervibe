# `@hypervibe/plugin-appstoreconnect`

Opt-in Hypervibe plugin (Plugin API v3) for managing iOS apps on Apple App Store Connect:

- **Provider (`appstoreconnect`):** Connects with an App Store Connect Team API key (`keyId`, `issuerId`, `.p8` `privateKey`).
- **Desired-state convergence (`ios` spec section via `hv_plan` / `hv_apply`):** Registers Bundle IDs, enables declared App ID capabilities, checks App Store app records, and manages TestFlight beta groups and tester membership.
- **Managed CI secrets:** Projects verified App Store Connect Team API credentials into GitHub Actions release workflows.
- **Commands (`hv_appstore_status`, `hv_appstore_submit`):** Inspect TestFlight builds, beta groups, testers, submission readiness, and App ID capabilities, and preview/confirm promotion of a verified TestFlight build to App Store review.

## Install

```bash
hypervibe plugin add @hypervibe/plugin-appstoreconnect
```

## Connect

Create a Team API key under **Users and Access -> Integrations** at `https://appstoreconnect.apple.com/access/integrations/api` (App Manager role for TestFlight/builds/submissions, or Admin role to register Bundle IDs and enable capabilities), then add it through `hv_connections`:

```bash
hypervibe connections --provider appstoreconnect --credentials-ref file:/absolute/path/appstoreconnect.json
```
