# `@hypervibe/plugin-cloudflare`

Opt-in Hypervibe plugin (Plugin API v4) for Cloudflare DNS, Registrar, Turnstile, Email Routing, Single Redirects, and Worker-based edge maintenance and migration handoffs.

Core GCP, AWS, and Azure deployments (including Google Cloud DNS, Amazon Route 53, and Azure DNS) run with zero plugins. Install `@hypervibe/plugin-cloudflare` when a repository uses Cloudflare.

## Install

```bash
hypervibe plugin add @hypervibe/plugin-cloudflare
```

## Connect

Open the local browser setup page for a domain:

```bash
hypervibe connections --provider cloudflare --scope example.com --action connect
```

Or connect from an environment or `.env` file:

```bash
hypervibe connections --provider cloudflare --scope example.com --credentials-ref dotenv:/absolute/path/.env --credentials-map '{"apiToken":"CLOUDFLARE_API_TOKEN","accountId":"CLOUDFLARE_ACCOUNT_ID"}'
```
