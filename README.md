# Lead intake and triage

The Milestone 1 dashboard checks API health, database readiness and one synthetic email stored in PostgreSQL. The sample's ID and creation time persist across restarts. It lives in a separate table so it can be displayed before the intake pipeline exists.

## Run locally

Use Node 24 and a PostgreSQL database. Create `api/.env` and set `DATABASE_URL` to your PostgreSQL connection string. Copy `web/.env.example` to `web/.env`.

In `api/`, run `npm ci --include=dev`, `npm run build` and `npm start`. In a second terminal in `web/`, run `npm ci --include=dev` and `npm run dev`. Open the dashboard at `http://localhost:5173`.

| GET endpoint | Expected response |
| --- | --- |
| `/healthz` | HTTP 200 while the process is serving |
| `/readyz` | HTTP 503 during bootstrap, then HTTP 200 after the migration commits |
| `/api/sample` | A PostgreSQL row with ID `demo-001`, source, original text and creation time |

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
