# Lead intake and triage

Paste a synthetic inquiry or choose one of the three editable presets. **Triage lead** extracts fields with Groq, checks email MX and the company website, and saves a decision and processing trace in PostgreSQL. Expand **Extraction** and **Verification** to inspect the evidence. Service checks and the original deployment sample appear below the form.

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
