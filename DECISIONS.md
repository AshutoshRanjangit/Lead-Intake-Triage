# Lead triage engineering decisions

The React dashboard and public Express API share one intake pipeline. PostgreSQL holds the original text, model output, verification evidence, review history and webhook outbox. Saving a qualifying transition and its outbound event in one transaction lets a worker resume delivery after a restart.

**Batch concurrency and quotas.** Two active jobs share Groq capacity. Each model attempt reserves estimated tokens in PostgreSQL under a short lock, with 20% headroom against configured limits. Persisting reservations and cooldowns keeps them effective across restarts. Delayed work releases its worker slot. On deployed revision `a930a84`, 50 rows finished in 315.456 seconds with 42 unique leads, four duplicates, four invalid rows and zero model fallbacks. The batch finished after the browser tab closed.

**Deduplication.** All channels fingerprint normalized inquiry text and preserve its case. A duplicate links to the original lead and consumes no pipeline slot. A lease token prevents an interrupted worker from overwriting its successor. Repeated intake returns the immutable first decision, while the dashboard shows subsequent human edits.

**Model failure and routing.** Each lead gets at most two model attempts. An exhausted retry budget produces a saved, schema-valid review result with the reason in its trace. For eligible sales or partnership inquiries, either verified sender MX or a reachable website satisfies verification. A website timeout can coexist with valid MX. Personal email, support intent and confidence below 0.75 each require review.

**Input and URL handling.** The API validates JSON and CSV before admitting work. Website checks resolve and validate destination addresses before connecting and repeat validation on redirects. Webhook sends revalidate the saved destination, disable redirects and expose only its hostname in the dashboard.

**A bug we reproduced.** A model fixture returned budget `12` for “a quote for 12 seats.” The grounding check accepted it because the digits appeared in the inquiry. The fix excludes headcount spans and requires financial context for bare numbers. Regression tests distinguish seat counts from genuine budgets, including when both numbers match. All 16 PostgreSQL-backed tests passed on the fixed code. [Grounding tests](api/src/test/triage.test.mjs)

**Next two weeks.** In week one, track readiness and queue delays. After four hours without requests from the test client, readiness took 23.713 seconds, then 0.822 seconds warm. Provider sleep logs were unavailable. In week two, add reviewer authentication and protect stored webhook URLs before accepting production leads or long-lived receiver credentials.
