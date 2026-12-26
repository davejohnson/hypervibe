# @hypervibe/plugin-testmail

Optional Hypervibe plugin for end-to-end testing of signup, password-reset, and notification email flows using [Testmail.app](https://testmail.app) temporary inboxes — with zero DNS/MX changes and zero core Hypervibe bloat.

## Install

From npm (once published):

```bash
hypervibe plugin add @hypervibe/plugin-testmail
```

Or from a local checkout of this repository:

```bash
npm --prefix plugins/testmail run build
hypervibe plugin add ./plugins/testmail
```

Verify installation:

```bash
hypervibe plugin list
```

## Usage

1. Connect your Testmail.app namespace and API key via Hypervibe's private local browser page:

   ```text
   hv_connections provider="testmail" action="connect"
   ```

2. Trigger your non-production app's email flow to `<namespace>.<tag>@inbox.testmail.app` (using a unique per-run tag such as `signup-42`).

3. Read received emails and extracted verification/reset links:

   ```text
   hv_logs source="test-inbox" tag="signup-42" waitSeconds=30
   ```

   When `env` is supplied, Hypervibe enforces that the environment is explicitly declared `production: false` in your spec.

## Uninstall

```bash
hypervibe plugin remove @hypervibe/plugin-testmail
```
