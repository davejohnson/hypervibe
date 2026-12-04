# A dedicated test inbox on Google Cloud

A nonproduction Cloud Run service can receive synthetic email at a new SendGrid hostname while a different environment keeps its existing inbound route. This is intended for disposable staging mailboxes. SendGrid forwards mail addressed to **any** local part of the new hostname to the receiving application. The callback must accept untrusted parsed mail and restrict access to test messages.

Declare the following on the Google environment. It must set `production` to `false`. The donor environment must already have verified SendGrid domain authentication for the parent and a recorded Cloudflare zone.

```json
{
  "inboundTestEmail": {
    "fromEnvironment": "staging",
    "hostname": "signup-tests.staging.example.com",
    "service": "web",
    "path": "/__test/inbox/inbound"
  }
}
```

Run `hv_plan env="staging-gcp" scope="test-inbound-email"`. Review and approve the exact hostname and Cloud Run HTTPS destination before `hv_apply`. The first plan creates a new parse setting. A second run checks the resulting route and prepares an independent OpenTofu plan to add the single MX record with priority 10 and destination `mx.sendgrid.net`. Review and apply it, then check `hv_status` or repeat the scoped plan for public DNS propagation. No plan purchases a subscription or changes SendGrid signing. Existing account terms and Cloud Run request charges apply.

SendGrid documents creation by hostname, requires an authenticated domain and describes the hostname as globally unique. The control plane checks the account list and exact hostname, submits one POST for creation, and records route ownership only after the exact documented 201 creation response. Optional policy attachment is a separate operation. SendGrid does not document an idempotency key, a conditional create header, or an exact error for a conflicting concurrent creation. Hypervibe never sends PATCH or DELETE for this feature. A lost or incomplete response leaves the original creation attempt unconfirmed. [Creation](https://www.twilio.com/docs/sendgrid/api-reference/settings-inbound-parse/create-a-parse-setting) · [Hostname requirements](https://www.twilio.com/docs/sendgrid/ui/account-and-settings/inbound-parse) · [Signing](https://www.twilio.com/docs/sendgrid/for-developers/parsing-email/securing-your-parse-webhooks)

### If SendGrid did not confirm creation

Run the same scoped plan in the original Hypervibe profile. If the authenticated account list and the exact hostname both show the original Google callback, spam checking enabled and parsed mail delivery, Hypervibe can offer a DNS-only review. A visible security policy falls outside the original request and blocks this path. Omission of a policy in both responses leaves signing unverified. A missing, changed or unreadable route also blocks publication.

Open the saved plan’s browser review. It names the externally managed SendGrid route, the Google environment and callback, and the new Cloudflare MX. Approving it allows Hypervibe to publish **one MX for every address at that hostname**. Apply the reviewed plan with `hv_apply planId="<plan-id>" useBrowserApproval=true`. Hypervibe checks the current route, Google service and DNS again before applying. The original SendGrid attempt stays unconfirmed, including after MX publication. Status reports the externally observed route and the MX ownership separately. An MX already present without private Hypervibe ownership evidence blocks this workflow.

The planner checks a complete Cloudflare record inventory, the public nameserver delegation, the exact target hostname and applicable wildcard or delegation. Applying the DNS plan checks them again, with both environments and the zone locked against concurrent Hypervibe changes. Other systems can change provider settings independently. A pending DNS write can recover through a read-only receipt update only when private engine state and Cloudflare establish the same MX identity. No cloud resource is automatically removed by dropping this declaration. Creation receipts belong to the original local profile. A different profile without that private state cannot adopt the resources.

Keep the donor declaration through both approvals and confirmed MX ownership. After that, the Google environment retains the SendGrid submission record and its own MX receipt. Before pausing or retiring the donor, check the old mailbox separately. Switch its actual test consumers and verify delivery through the Google app. Preserve the receiving service for anyone still sending to the old hostname. The test inbox plan cannot transfer or delete that older route. Once those dependencies are resolved, the new inbox can survive removal of the donor’s workloads and web-domain attachment or retirement of the donor declaration. The target keeps the original `fromEnvironment` name as provenance and verifies the saved provider identities directly. The authenticated SendGrid parent, its required DNS records, the Cloudflare zone and the verified provider connections must remain available. Changing or deleting those shared resources requires its own migration. This feature neither migrates them nor verifies that another retirement plan preserves them.

`configured` means that the provider route and public MX have been observed. To verify delivery before switching public web traffic, have the test runner allocate a mailbox on the verified target, send one synthetic message and retrieve the expected link through the application's authenticated inbox. Record only the outcome. Routing status and mock tests do not establish live delivery.
