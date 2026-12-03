# Lead triage engineering decisions

The React dashboard and public Express API share one intake pipeline. PostgreSQL holds the original text, model output, verification evidence, review history and webhook outbox. Saving a qualifying transition and its outbound event in one transaction lets a worker resume delivery after a restart.

**Batch concurrency and quotas.** Two active jobs share Groq capacity. Each model attempt reserves estimated tokens in PostgreSQL under a short lock, with 20% headroom against configured limits. Persisting reservations and cooldowns keeps them effective across restarts. Delayed work releases its worker slot. On deployed revision `a930a84`, 50 rows finished in 315.456 seconds with 42 unique leads, four duplicates, four invalid rows and zero model fallbacks. The batch finished after the browser tab closed.

**Deduplication.** All channels fingerprint normalized inquiry text and preserve its case. A duplicate links to the original lead and consumes no pipeline slot. A lease token prevents an interrupted worker from overwriting its successor. Repeated intake returns the immutable first decision, while the dashboard shows subsequent human edits.

**Model failure and routing.** The API validates each extraction and allows two attempts. Exhaustion saves a review lead with a trace. For eligible sales or partnership inquiries, either sender MX or a live website satisfies verification. Personal email, support requests and low confidence route to review.

**Input and URL handling.** Groq credentials stay on the server. The API bounds JSON and CSV inputs. A bad header rejects the upload. Invalid records get row-level errors, and broken quoting preserves the valid prefix. Website checks validate DNS addresses before connecting and on redirects. Webhook sends revalidate the destination, disable redirects and expose only its hostname in the dashboard.

**A live routing bug.** The public API sent keyboard gibberish to review because it lacked contact details. Unknown intent alone is ambiguous, so extraction now identifies unintelligible or clearly unrelated content separately. Backend rules reject those categories and record why. With real Groq, the fixed API rejected the original gibberish and kept “How much for 3 seats?” in review. [Routing regressions](api/src/test/triage.test.mjs)

**Next two weeks.** In week one, track readiness and queue delays. After four hours without requests from the test client, readiness took 23.713 seconds, then 0.822 seconds warm. Provider sleep logs were unavailable. In week two, add reviewer authentication and protect stored webhook URLs before accepting production leads or long-lived receiver credentials.
