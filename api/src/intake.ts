import express, { type ErrorRequestHandler } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import { enqueue, fingerprint, input } from "./queue.js";
import { batches } from "./batches.js";
import { UploadError } from "./csv.js";
import multer from "multer";
export function intake(pool: Pool, ready: () => boolean, wake: () => void) {
  const router = express.Router();
  let batchAdmissions: number[] = [];
  let recent: number[] = [];
  router.use((_req, res, next) => {
    if (!ready()) { res.status(503).json({ error: "Database unavailable" }); return; }
    next();
  });
  router.use("/batches", (req,res,next) => {
    if (req.method === "POST") {
      batchAdmissions = batchAdmissions.filter(t => t > Date.now()-60000);
      if (batchAdmissions.length >= 3) { res.set("Retry-After","60").status(429).json({error:"Batch admission busy"}); return; }
      batchAdmissions.push(Date.now());
    }
    next();
  }, batches(pool,wake));
  router.get("/leads/:id", async (req, res) => {
    if (!z.uuid().safeParse(req.params.id).success) { res.status(404).json({ error: "Unknown lead" }); return; }
    const { rows } = await pool.query("SELECT id, raw_text, source, created_at, result, failure FROM leads WHERE id=$1", [req.params.id]);
    if (!rows.length) { res.status(404).json({ error: "Unknown lead" }); return; }
    const { id, result, failure, ...metadata } = rows[0];
    res.json(result ? { ...metadata, ...result } : { lead_id: id, processing: !failure, error: failure });
  });
  router.post("/ingest", express.json({ limit: "64kb", strict: false }), async (req, res) => {
    if (!req.is("application/json")) { res.status(415).json({ error: "Expected application/json" }); return; }
    const parsed = input.safeParse(req.body);
    if (!parsed.success) {
      const field = parsed.error.issues[0].path[0] ?? "raw_text";
      res.status(400).json({ field, error: "Invalid " + String(field) }); return;
    }
    const prior = await pool.query("SELECT result FROM leads WHERE fingerprint=$1",[fingerprint(parsed.data.raw_text)]);
    if (prior.rows[0]?.result) { res.json(prior.rows[0].result); return; }
    recent = recent.filter(t => t > Date.now()-60000);
    if (!prior.rowCount && recent.length >= 10) {
      res.set("Retry-After","60").status(429).json({error:"Intake busy"}); return;
    }
    if (!prior.rowCount) recent.push(Date.now());
    const receipt = await enqueue(pool,parsed.data,"interactive");
    wake();
    const deadline = Date.now()+20000;
    let pause = 150;
    while (Date.now() < deadline && !res.destroyed) {
      const {rows:[lead]} = await pool.query("SELECT result,failure,due_at FROM leads WHERE id=$1",[receipt.id]);
      if (lead.result) { res.status(receipt.duplicate ? 200 : 201).json(lead.result); return; }
      if (lead.failure) { res.status(500).json({lead_id:receipt.id,error:lead.failure}); return; }
      if (lead.due_at.getTime() > deadline) break;
      await delay(pause);
      pause = Math.min(1000,pause*2);
    }
    if (!res.destroyed) res.set("Retry-After","5").status(503).json({lead_id:receipt.id,error:"Lead processing"});
  });
  const errors: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof UploadError) res.status(err.status).json({error:err.message});
    else if (err instanceof multer.MulterError) res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({error:err.message});
    else if (err.type === "entity.too.large") res.status(413).json({ error: "Body exceeds 64 KiB" });
    else if (err.type === "entity.parse.failed") res.status(400).json({ error: "Invalid JSON" });
    else res.status(503).json({ error: "Intake temporarily unavailable" });
  };
  router.use(errors);
  return router;
}
