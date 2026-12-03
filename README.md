# Lead intake and triage

- [Open the live dashboard](https://lead-triage-web.onrender.com)
- [Public intake API](https://lead-triage-api-uipl.onrender.com/api/ingest) — send a JSON `POST` using the example below.

Choose **Business inquiry**, **Incomplete inquiry**, or **Spam**, edit the text, and select **Triage lead**. Open **Extraction** and **Verification** to see what Groq extracted and what DNS and HTTP verified. To try multiple leads together, save the [three-row CSV example](#upload-a-csv-batch) and upload it under **CSV batch**. Use synthetic data on this public dashboard.

## Try the live API

Run this in PowerShell on Windows. The JSON goes through standard input so its quotation marks reach curl intact.

```powershell
'{"source":"dm","raw_text":"Our billing dashboard shows the same invoice twice. Can support help?"}' | curl.exe --disable --silent --show-error --include --max-time 90 -H "Content-Type: application/json" --data-binary "@-" https://lead-triage-api-uipl.onrender.com/api/ingest
```

The live API returned HTTP 201 with the body below. Repeating the command returned HTTP 200 with the same ID and body. If a reviewer later approves a lead, repeating its intake still returns the original decision. Open the lead on the dashboard for its current status.

<details>
<summary>Recorded response from the public API</summary>

```json
{
  "trace": [
    {"step": "Extraction", "detail": "openai/gpt-oss-20b · 506 tokens · 430 ms"},
    {"step": "Email MX", "detail": "Skipped · no evidenced email"},
    {"step": "Website", "detail": "Skipped · no business domain"},
    {"step": "Routing", "detail": "NEEDS_REVIEW · Support inquiry requires review."}
  ],
  "status": "NEEDS_REVIEW",
  "lead_id": "38cd31f6-6e1c-4026-9b34-d5d98d131c52",
  "extracted": {
    "email": null, "budget": null, "intent": "SUPPORT",
    "summary": "User reports that the billing dashboard is showing the same invoice twice and is requesting support assistance.",
    "urgency": "LOW", "company_name": null, "contact_name": null, "company_domain": null,
    "missing_fields": ["contact_name", "email", "company_name", "company_domain", "budget"],
    "confidence_score": 0.95
  },
  "enrichment": {
    "domain_valid": false, "website_live": false, "is_free_email": false,
    "website_title": null, "enrichment_errors": [], "website_status_code": null
  },
  "routing_reason": "Support inquiry requires review."
}
```

</details>

The deployed 50-row batch and readiness timings are recorded in [Engineering decisions](DECISIONS.md).

## Run locally

Use Node 24 and a PostgreSQL database. Set `DATABASE_URL` and `GROQ_API_KEY` in `api/.env`. For local development set `VITE_API_BASE_URL=http://localhost:3000` in `web/.env`.

In `api/`, run `npm ci --include=dev`, `npm run build` and `npm start`. In a second terminal in `web/`, run `npm ci --include=dev` and `npm run dev`. Open the dashboard at `http://localhost:5173`.

The API uses the system DNS resolver by default. If the MX trace shows `ECONNREFUSED` on Windows, run `Get-DnsClientServerAddress -AddressFamily IPv4` and set `DNS_SERVERS` in the API environment to the comma-separated DNS addresses for the active adapter. Restart the API. This setting is specific to the network where the API runs.

| GET endpoint | Expected response |
| --- | --- |
| `/healthz` | HTTP 200 while the process is serving |
| `/readyz` | HTTP 503 during bootstrap, then HTTP 200 after the migration commits |
| `/api/sample` | A PostgreSQL row with ID `demo-001`, source, original text and creation time |
| `/api/leads/:id` | Saved inquiry, source, creation time, extraction, routing reason and trace |

## Submit an inquiry

From PowerShell, with the local API running:

```powershell
$body = @{ source = 'form'; raw_text = 'Can you share pricing? My email is demo.triage@gmail.com.' } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/ingest -ContentType application/json -Body $body
```

A new inquiry returns HTTP 201. Repeating the same text returns HTTP 200 and the saved result. Matching uses case-preserving text after Unicode NFC, line ending and outer whitespace normalization. A missing or blank `raw_text` returns HTTP 400 with `field` set to `raw_text`. Requests accept up to 6,000 characters and an optional source of `email`, `form`, `dm` or `transcript`. A persistent extraction failure produces a saved review lead with the failure recorded in its trace. Use synthetic inputs on this public demo.

## Upload a CSV batch

Open **CSV batch** on the dashboard or POST a multipart file to `/api/batches` under the field name `file`. Use a UTF-8 CSV up to 1 MiB with at most 100 data records. Required headers are `source` and `raw_text`. The optional `external_id` column and other columns listed here can appear in any order.

```csv
source,raw_text,external_id
form,"Can you share pricing for 12 seats?",demo-1
dm,"Can you share pricing for 12 seats?",demo-2
email,,demo-3
```

This example produces one lead, one duplicate linked to that lead, and one invalid row. HTTP 202 includes a durable `batch_id`. Reopen the dashboard URL containing `?batch=…` or GET `/api/batches/:id` for row numbers, progress, errors and final outcomes. Record numbers count the header as record 1. If quoting makes the tail ambiguous, the valid prefix is retained and the affected line range is reported.

Two workers share the interactive and CSV queue. Migration 3 preserves existing leads and adds durable scheduling. On startup the API resumes pending leads and waits for outstanding leases before taking ownership. If a synchronous request returns HTTP 503 with a lead ID, inspect `/api/leads/:id` or resubmit the original text after the indicated delay.

Set `GROQ_RPM`, `GROQ_TPM`, `GROQ_RPD` and `GROQ_TPD` on the API to match the account's request and token allowances per minute and per day. Demo defaults are 10, 8,000, 1,000 and 200,000 respectively. The worker uses 80% of each allowance, reserves estimated tokens before each model attempt and records actual usage when available. Reservations and provider cooldowns are stored in PostgreSQL so restarts retain the usage window.

## Review and deliver a lead

In **Lead dashboard**, select a status and open a lead. **Current fields** shows the latest decision. **Original extraction and verification** preserves the intake evidence. Approving a **Needs Review** lead applies your edits and rechecks any changed email or company domain. Rejecting records the decision without applying edits. A repeated intake still returns the original result.

Open **Webhook settings** to save a disposable HTTP(S) JSON receiver you control. Saving validates its destination. The dashboard displays its hostname. The private database retains the full URL to support delivery and retry. Each new auto-qualified or approved event gets a stable event ID, an immutable payload, and the receiver configured at that transition. Use **Send Webhook** for an event that had no configured receiver, or **Retry Webhook** for a failed delivery. Both the payload and the original destination are preserved on retry. A receiver can deduplicate on the `X-LeadTriage-Event-Id` header after an ambiguous response.

**Export filtered CSV** downloads every completed lead matching the selected status, including later pages. The API accepts the same `status` query on `GET /api/leads` and `GET /api/export.csv`. To inspect an event or its attempts, open the lead's **Webhook delivery** section.

## Checks

From `api/`, run `npm run build` then `npm test`. To include the PostgreSQL concurrency test, set `TEST_DATABASE_URL` in the shell to a disposable direct PostgreSQL connection with schema creation privileges. The test creates and removes its own schema. From `web/`, run `npm run build`.

To make one real provider request, set `GROQ_API_KEY` in `api/.env` and run `npm run smoke:groq` in the built API directory. The command submits the fixed synthetic inquiry, validates the strict extraction and prints the actual model, token usage and elapsed time. A missing key, HTTP error, incomplete response or invalid extraction exits with an error.

## Deploy on Render

After the reviewed revision is on the remote branch, create a Render Blueprint from `render.yaml`. It defines a Free Node API and a static dashboard. The API runs migrations on startup and Render checks `/readyz`.

| Service | Setting | Value |
| --- | --- | --- |
| API | `DATABASE_URL` | Pooled connection string from the Neon Free project's Connect dialog, including its TLS parameters |
| API | `GROQ_API_KEY` | Groq project key |
| API | `GROQ_MODEL` | Defaults to `openai/gpt-oss-20b` |
| API | `WEB_ORIGIN` | Exact public HTTPS origin of the static dashboard |
| Static site | `VITE_API_BASE_URL` | Public HTTPS origin of the API, without a route suffix |

Use the assigned Render hostnames for both origins. If they differ from the values entered at creation, update the settings, redeploy the API and rebuild the static site. Open the dashboard and confirm both service checks and the synthetic record. Reload after an API restart and compare the ID and creation time. The Groq smoke command can run locally with the same model and key as the deployment.
