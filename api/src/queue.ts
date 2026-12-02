import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";

export const input = z.object({
  raw_text: z.string().max(6000).refine(s => s.trim().length > 0 && !s.includes("\0")),
  source: z.enum(["email", "form", "dm", "transcript"]).optional(),
  external_id: z.string().max(256).refine(s => !s.includes("\0")).optional(),
});

export function fingerprint(text: string) {
  return createHash("sha256").update(text.normalize("NFC").replace(/\r\n?/g,"\n").trim()).digest("hex");
}
export async function enqueue(db: Pool | PoolClient, lead: z.infer<typeof input>, channel: "csv" | "interactive") {
  const hash = fingerprint(lead.raw_text);
  const id = randomUUID();
  const inserted = await db.query(
    "INSERT INTO leads(id,fingerprint,raw_text,source,external_id,channel) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(fingerprint) DO NOTHING",
    [id,hash,lead.raw_text,lead.source ?? "unspecified",lead.external_id,channel]);
  if (inserted.rowCount) return { id, duplicate: false };
  const existing = await db.query("SELECT id FROM leads WHERE fingerprint=$1",[hash]);
  return { id: String(existing.rows[0].id), duplicate: true };
}

export const migration = `
ALTER TABLE leads DROP CONSTRAINT leads_check,
  ADD COLUMN due_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN channel text NOT NULL DEFAULT 'interactive',
  ADD COLUMN failures integer NOT NULL DEFAULT 0,
  ADD COLUMN failure text,
  ADD CONSTRAINT lead_claim CHECK ((claim_token IS NULL) = (expires_at IS NULL)),
  ADD CONSTRAINT lead_finished CHECK (result IS NULL OR
    (claim_token IS NULL AND failure IS NULL AND result ?& ARRAY['lead_id','status','extracted','enrichment','routing_reason','trace']));
CREATE INDEX pending_leads ON leads (due_at,expires_at) WHERE result IS NULL AND failure IS NULL;
CREATE TABLE batches (id uuid PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE batch_rows (
  batch_id uuid NOT NULL REFERENCES batches, record integer NOT NULL,
  lead_id uuid REFERENCES leads, duplicate boolean NOT NULL, error text, source text, external_id text,
  PRIMARY KEY(batch_id,record), CHECK ((lead_id IS NULL) = (error IS NOT NULL))
);
CREATE TABLE groq_usage (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, model text NOT NULL, lead_id uuid NOT NULL,
  attempted_at timestamptz NOT NULL DEFAULT now(), estimate integer NOT NULL, tokens integer
);
CREATE INDEX groq_usage_window ON groq_usage(model,attempted_at);
CREATE INDEX groq_usage_lead ON groq_usage(lead_id);
CREATE TABLE groq_cooldown (model text PRIMARY KEY, until_at timestamptz NOT NULL);
`;
