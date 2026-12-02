import type { Pool } from "pg";
import { extract, RateLimited } from "./extract.js";

export class Deferred extends Error {
  constructor(readonly at: Date) { super("Waiting for provider capacity"); }
}
export class Exhausted extends Error {}

function limit(key: string, fallback: number) {
  const value = Number(process.env[key] ?? fallback);
  if (!Number.isFinite(value) || value < 1) throw new Error("Invalid " + key);
  return Math.max(1, Math.floor(value * .8));
}

export function pacedExtract(pool: Pool, leadId: string, deadline?: AbortSignal) {
  return async (text: string, maxTokens = 1024) => {
    deadline?.throwIfAborted();
    const model = process.env.GROQ_MODEL || "openai/gpt-oss-20b";
    const estimate = Math.ceil(Buffer.byteLength(text) / 3) + 450 + maxTokens;
    const rpm = limit("GROQ_RPM", 10), tpm = limit("GROQ_TPM", 8000);
    const rpd = limit("GROQ_RPD", 1000), tpd = limit("GROQ_TPD", 200000);
    const client = await pool.connect();
    let id: string;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(384721,2)");
      const {rows:[usage]} = await client.query(
        "SELECT count(*)::int AS daily, coalesce(sum(coalesce(tokens,estimate)),0)::int AS daily_tokens, " +
        "count(*) FILTER(WHERE attempted_at > now()-interval '1 minute')::int AS rpm, " +
        "coalesce(sum(coalesce(tokens,estimate)) FILTER(WHERE attempted_at > now()-interval '1 minute'),0)::int AS tpm, " +
        "min(attempted_at + interval '1 minute') FILTER(WHERE attempted_at > now()-interval '1 minute') AS next, " +
        "(SELECT until_at FROM groq_cooldown WHERE model=$1 AND until_at>now()) AS cooldown, " +
        "(SELECT count(*)::int FROM groq_usage WHERE lead_id=$2) AS attempts " +
        "FROM groq_usage WHERE model=$1 AND attempted_at>now()-interval '24 hours'",[model,leadId]);
      if (usage.attempts >= 2 || usage.daily >= rpd || usage.daily_tokens + estimate > tpd || estimate > tpm)
        throw new Exhausted("Provider attempt or daily budget reached");
      const due = Math.max(usage.cooldown?.getTime() ?? 0,
        usage.rpm >= rpm || usage.tpm + estimate > tpm ? usage.next.getTime() + 50 : 0);
      if (due > Date.now() + 120000) throw new Exhausted("Provider cooldown exceeds retry budget");
      if (due > Date.now()) throw new Deferred(new Date(due));
      const saved = await client.query("INSERT INTO groq_usage(model,lead_id,estimate) VALUES($1,$2,$3) RETURNING id",[model,leadId,estimate]);
      id = saved.rows[0].id;
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
    try {
      deadline?.throwIfAborted();
      const result = await extract(text,maxTokens,deadline);
      if (Number.isSafeInteger(result.tokens)) await pool.query("UPDATE groq_usage SET tokens=$2 WHERE id=$1",[id,result.tokens]);
      return result;
    } catch (error) {
      if (error instanceof RateLimited) {
        const until = new Date(Date.now() + error.waitMs);
        await pool.query("INSERT INTO groq_cooldown VALUES($1,$2) ON CONFLICT(model) DO UPDATE SET until_at=greatest(groq_cooldown.until_at,excluded.until_at)",[model,until]);
        if (error.waitMs > 120000) throw new Exhausted("Provider cooldown exceeds retry budget");
        throw new Deferred(until);
      }
      throw error;
    }
  };
}
