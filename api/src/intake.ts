import express, { type ErrorRequestHandler } from "express";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { triage } from "./triage.js";

const input = z.object({
  raw_text: z.string().max(6000).refine(s => s.trim().length > 0),
  source: z.enum(["email", "form", "dm", "transcript"]).optional(),
  external_id: z.string().max(256).optional(),
});

export function intake(pool: Pool, ready: () => boolean) {
  const router = express.Router();
  let active = 0;
  let recent: number[] = [];
  router.use((_req, res, next) => {
    if (!ready()) { res.status(503).json({ error: "Database unavailable" }); return; }
    next();
  });
  router.get("/leads/:id", async (req, res) => {
    if (!z.uuid().safeParse(req.params.id).success) { res.status(404).json({ error: "Unknown lead" }); return; }
    const { rows } = await pool.query("SELECT id, raw_text, source, created_at, result FROM leads WHERE id=$1", [req.params.id]);
    if (!rows.length) { res.status(404).json({ error: "Unknown lead" }); return; }
    const { id, result, ...metadata } = rows[0];
    res.json(result ? { ...metadata, ...result } : { lead_id: id, processing: true });
  });
  router.post("/ingest", express.json({ limit: "64kb", strict: false }), async (req, res) => {
    if (!req.is("application/json")) { res.status(415).json({ error: "Expected application/json" }); return; }
    const parsed = input.safeParse(req.body);
    if (!parsed.success) {
      const field = parsed.error.issues[0].path[0] ?? "raw_text";
      res.status(400).json({ field, error: "Invalid " + String(field) }); return;
    }
    const { raw_text, source, external_id } = parsed.data;
    const hash = createHash("sha256").update(raw_text.normalize("NFC").replace(/\r\n?/g, "\n").trim()).digest("hex");
    const duplicate = async () => {
      const { rows } = await pool.query("SELECT id, result FROM leads WHERE fingerprint=$1", [hash]);
      if (!rows.length) return false;
      if (rows[0].result) { res.json(rows[0].result); return true; }
      return false;
    };
    if (await duplicate()) return;
    recent = recent.filter(time => time > Date.now() - 60000);
    if (active >= 2 || recent.length >= 10) { res.set("Retry-After","60").status(429).json({ error: "Intake busy" }); return; }
    active++;
    try {
      const token = randomUUID();
      const { rows } = await pool.query(
        "INSERT INTO leads(id,fingerprint,raw_text,source,external_id,claim_token,expires_at) VALUES($1,$2,$3,$4,$5,$6,now()+interval '90 seconds') " +
        "ON CONFLICT(fingerprint) DO UPDATE SET claim_token=excluded.claim_token, expires_at=excluded.expires_at " +
        "WHERE leads.result IS NULL AND leads.expires_at <= now() RETURNING id,raw_text",
        [randomUUID(), hash, raw_text, source ?? "unspecified", external_id ?? null, token]);
      if (!rows.length) {
        if (await duplicate()) return;
        const pending = await pool.query("SELECT id FROM leads WHERE fingerprint=$1", [hash]);
        res.set("Retry-After","5").status(503).json({ lead_id: pending.rows[0].id, error: "Lead processing" }); return;
      }
      recent.push(Date.now());
      const result = { lead_id: rows[0].id, ...await triage(rows[0].raw_text) };
      const saved = await pool.query("UPDATE leads SET result=$1,claim_token=NULL,expires_at=NULL WHERE id=$2 AND claim_token=$3", [result, result.lead_id, token]);
      if (!saved.rowCount) { res.status(503).json({ error: "Lead processing" }); return; }
      res.status(201).json(result);
    } finally { active--; }
  });
  const errors: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err.type === "entity.too.large") res.status(413).json({ error: "Body exceeds 64 KiB" });
    else if (err.type === "entity.parse.failed") res.status(400).json({ error: "Invalid JSON" });
    else res.status(503).json({ error: "Intake temporarily unavailable" });
  };
  router.use(errors);
  return router;
}
