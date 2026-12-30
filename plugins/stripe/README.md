# @hypervibe/plugin-stripe

Opt-in Hypervibe plugin for Stripe and Stripe Projects:

- **Stripe payments (`stripe`):** Environment-scoped sandbox/live Stripe API keys, product & price catalog reconciliation, webhook endpoint lifecycle, hosting runtime credential projection, and webhook status reads (`hv_logs source="stripe-webhooks"`).
- **Stripe Projects (`stripe-projects`):** Read-only `stripe-projects://<environment>/<provider>/<service>` credential resolution from an operator-pulled Stripe CLI Projects environment.

## Install

```bash
hypervibe plugin add @hypervibe/plugin-stripe
```

## Remove

```bash
hypervibe plugin remove @hypervibe/plugin-stripe
```
