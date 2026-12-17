# TextBuilder

Text a phone number, get a concise AI answer or step-by-step build plan by SMS.
No app install, no login wall. Built solo for Merry Shipmas (Dec 12–19, 2026)
for builders and creators.

- **Main challenge:** Linq "One Text Away" — inbound SMS via Linq webhook
  (`POST /webhook/linq`, Standard Webhooks signature verified), replies via
  Linq Partner API v3 `POST /v3/messages`.
- **Power-Up:** Nebius "Run it on open models" — inference on Nebius Token
  Factory (`https://api.tokenfactory.nebius.com/v1`, OpenAI-compatible).
  The live page shows a badge with the model name and measured latency.

## Run

```bash
node server.js          # zero dependencies, Node 18+
# or deploy worker.js to Cloudflare Workers (free tier)
```

## Environment

| Variable | Purpose |
| --- | --- |
| `PORT` | Listen port (default 3000) |
| `NEBIUS_API_KEY` | Nebius Token Factory API key |
| `NEBIUS_MODEL` | Open model ID (default `meta-llama/Llama-3.3-70B-Instruct`) |
| `LINQ_API_KEY` | Linq Partner API key (Bearer) |
| `LINQ_WEBHOOK_SECRET` | Webhook signing secret (`whsec_…`, from the Linq webhook subscription) |

Without keys the app runs in demo mode (local plan generator) so the live
link always works; with keys it answers real texts with the open model.
