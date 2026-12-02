import express from "express";
import multer from "multer";
import type { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { readCsv, UploadError } from "./csv.js";
import { fingerprint } from "./queue.js";

const upload = multer({ storage: multer.memoryStorage(), limits: { files: 1, fields: 0, fileSize: 1048576, parts: 2 } });
export function batches(pool: Pool, wake: () => void) {
  const router = express.Router();
  router.post("/", (req,_res,next) => req.is("multipart/form-data") ? next() : next(new UploadError("Expected multipart/form-data",415)),
    upload.single("file"), async (req,res) => {
      if (!req.file) throw new UploadError("One CSV file is required");
      const rows = readCsv(req.file.buffer).map(row => ({
        ...row, hash: row.lead && fingerprint(row.lead.raw_text), id: randomUUID(),
      }));
      const batch = randomUUID();
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        await db.query("INSERT INTO batches(id) VALUES($1)",[batch]);
        const data = JSON.stringify(rows);
        const inserted = await db.query(
          "INSERT INTO leads (id,fingerprint,raw_text,source,external_id,channel) " +
          "SELECT DISTINCT ON (hash) id,hash,lead->>'raw_text',lead->>'source',lead->>'external_id','csv' " +
          "FROM jsonb_to_recordset($1::jsonb) r(id uuid,hash text,lead jsonb,record int) WHERE hash IS NOT NULL " +
          "ORDER BY hash,record ON CONFLICT(fingerprint) DO NOTHING RETURNING id",[data]);
        await db.query("INSERT INTO batch_rows(batch_id,record,lead_id,duplicate,error,source,external_id) " +
          "SELECT $1,r.record,l.id,l.id IS NOT NULL AND NOT(r.id=ANY($3::uuid[])),r.error,r.lead->>'source',r.lead->>'external_id' " +
          "FROM jsonb_to_recordset($2::jsonb) r(id uuid,hash text,record int,error text,lead jsonb) LEFT JOIN leads l ON l.fingerprint=r.hash",
          [batch,data,inserted.rows.map(r => r.id)]);
        await db.query("COMMIT");
      } catch (err) { await db.query("ROLLBACK"); throw err; }
      finally { db.release(); }
      wake();
      res.status(202).json({ batch_id: batch, total: rows.length });
    });
  router.get("/:id", async (req,res) => {
    if (!z.uuid().safeParse(req.params.id).success) { res.status(404).json({error:"Unknown batch"}); return; }
    const {rows} = await pool.query(
      "SELECT r.record,r.lead_id,r.duplicate,coalesce(r.error,l.failure) AS error,coalesce(l.reviewed,l.result)->>'status' AS status," +
      "CASE WHEN r.error IS NOT NULL THEN 'invalid' WHEN l.failure IS NOT NULL THEN 'failed' WHEN l.result IS NOT NULL THEN 'done' " +
      "WHEN l.claim_token IS NOT NULL THEN 'processing' WHEN l.due_at>now() THEN 'waiting' ELSE 'queued' END AS state," +
      "CASE WHEN l.result IS NULL AND l.due_at>now() THEN l.due_at END AS next_retry " +
      "FROM batch_rows r LEFT JOIN leads l ON l.id=r.lead_id WHERE r.batch_id=$1 ORDER BY r.record",[req.params.id]);
    if (!rows.length) { res.status(404).json({error:"Unknown batch"}); return; }
    const terminal = rows.filter(row => ["invalid","failed","done"].includes(row.state)).length;
    res.json({ batch_id:req.params.id, total:rows.length, terminal_count:terminal, complete:terminal===rows.length, rows });
  });
  return router;
}
