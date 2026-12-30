# @hypervibe/plugin-sendgrid

Opt-in Hypervibe plugin for SendGrid transactional email management:

- Domain authentication and DNS verification records
- Single-sender verification and sender readiness checks
- Delivery event webhooks and ECDSA webhook signing
- Inbound Parse routes and security policy association
- Sanitized SendGrid Email Logs and request trace receipt verification

## Install

```bash
hypervibe plugin add @hypervibe/plugin-sendgrid
```

## Connect

```text
hv_connections provider="sendgrid" action="connect"
```

Keep the SendGrid management key separate from your application's `SENDGRID_API_KEY` (`mail.send`-only) runtime secret.
