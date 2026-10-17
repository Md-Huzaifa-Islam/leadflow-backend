# n8n example: HOT lead → Slack

`leadflow-hot-lead-alert.json` receives LeadFlow's outbound webhooks, verifies the HMAC
signature, keeps `lead.assigned` events for HOT leads and posts them to a Slack channel.

## Run it next to LeadFlow

```bash
docker run -d --name n8n --network leadflow-net -p 5678:5678 \
  -e NODE_FUNCTION_ALLOW_BUILTIN=crypto \
  -e LEADFLOW_WEBHOOK_SECRET=whsec_... \
  n8nio/n8n:1.80.0
```

1. Open http://localhost:5678, **Import from file** → `leadflow-hot-lead-alert.json`.
2. Pick your Slack credential in **Notify #sales** and activate the workflow.
3. In LeadFlow → **Settings → Integrations**, add an endpoint
   `http://n8n:5678/webhook/leadflow` for `lead.assigned`. Copy the secret it shows once
   into `LEADFLOW_WEBHOOK_SECRET` (restart the n8n container).
4. Use **Send test** on the endpoint, or run `pnpm simulate`.

## Payload

```json
{
  "id": "delivery uuid (same as the X-LeadFlow-Delivery header)",
  "event": "lead.assigned",
  "occurredAt": "2026-10-17T12:00:00.000Z",
  "data": {
    "lead": { "id": "…", "email": "…", "tier": "HOT", "score": 86, "stage": "NEW", "owner": { "name": "Sara Ahmed" } },
    "repName": "Sara Ahmed",
    "explanation": "Rule 'EU Enterprise' (…) → Territory DE → Sara Ahmed"
  }
}
```

Headers: `X-LeadFlow-Event`, `X-LeadFlow-Delivery`, and
`X-LeadFlow-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
Reject timestamps older than 5 minutes. Failed deliveries (non-2xx or timeout after 10 s)
are retried with exponential backoff (10 s, 20 s, 40 s … 8 attempts by default) and can be
redelivered from the UI.
