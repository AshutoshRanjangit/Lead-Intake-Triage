import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
import { reviewMigration } from "./outbox.js";
import { migration } from "./queue.js";

export const sample = {
  id: "demo-001",
  source: "email",
  raw_text: "Hi, I'm Mira from Fieldwork Studio. Could you send pricing for 12 seats? Reach me at mira@fieldwork.example.",
} as const;

export function databaseErrorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : "DATABASE_ERROR";
}

function transient(error: unknown): boolean {
  const code = databaseErrorCode(error);
  return code.startsWith("08") ||
    ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "EPIPE", "57P01", "57P02", "57P03", "53300"].includes(code) ||
    /connection terminated|timeout exceeded when trying to connect/i.test((error as Error)?.message ?? "");
}

async function applyMigration(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL statement_timeout = '8s'");
    await client.query("SELECT pg_advisory_xact_lock(384721, 1)");
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY)");
    const existing = await client.query("SELECT 1 FROM schema_migrations WHERE version = 1");
    if (!existing.rowCount) {
      await client.query(`
        CREATE TABLE deployment_samples (
          id text PRIMARY KEY,
          source text NOT NULL,
          raw_text text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await client.query("INSERT INTO deployment_samples (id, source, raw_text) VALUES ($1, $2, $3)",
        [sample.id, sample.source, sample.raw_text]);
      await client.query("INSERT INTO schema_migrations (version) VALUES (1)");
    }
    const intake = await client.query("SELECT 1 FROM schema_migrations WHERE version = 2");
    if (!intake.rowCount) {
      await client.query(`
        CREATE TABLE leads (
          id uuid PRIMARY KEY,
          fingerprint text NOT NULL UNIQUE,
          raw_text text NOT NULL,
          source text NOT NULL,
          external_id text,
          created_at timestamptz NOT NULL DEFAULT now(),
          claim_token uuid,
          expires_at timestamptz,
          result jsonb,
          CHECK ((result IS NULL AND claim_token IS NOT NULL AND expires_at IS NOT NULL)
              OR (result IS NOT NULL AND claim_token IS NULL AND expires_at IS NULL))
        )
      `);
      await client.query("INSERT INTO schema_migrations (version) VALUES (2)");
    }
    const batch = await client.query("SELECT 1 FROM schema_migrations WHERE version = 3");
    if (!batch.rowCount) {
      await client.query(migration);
      await client.query("INSERT INTO schema_migrations (version) VALUES (3)");
    }
    const review = await client.query("SELECT 1 FROM schema_migrations WHERE version = 4");
    if (!review.rowCount) {
      await client.query(reviewMigration);
      await client.query("INSERT INTO schema_migrations (version) VALUES (4)");
    }
    await client.query("COMMIT");
  } catch (error) {
    // Discard the session. PostgreSQL rolls back an open transaction on disconnect.
    client.release(true);
    throw error;
  }
  client.release();
}

export async function migrate(pool: Pool) {
  for (let attempt = 1; ; attempt++) {
    try {
      await applyMigration(pool);
      return;
    } catch (error) {
      if (attempt >= 3 || !transient(error)) throw error;
      console.warn("Retrying database bootstrap", { attempt, code: databaseErrorCode(error) });
      await delay(300 * 2 ** (attempt - 1) + Math.random() * 200);
    }
  }
}
