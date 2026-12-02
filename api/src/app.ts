import cors from "cors";
import { intake } from "./intake.js";
import { Worker } from "./worker.js";
import express from "express";
import type { Pool } from "pg";
import { databaseErrorCode, sample } from "./db.js";

export function createApp(pool: Pool, isReady: () => boolean, webOrigin?: string, worker = new Worker(pool)) {
  const app = express();
  app.disable("x-powered-by");
  const origins = ["http://localhost:5173", "http://127.0.0.1:5173"];
  if (webOrigin) origins.push(new URL(webOrigin).origin);
  app.use(cors({ origin: origins, methods: ["GET", "PUT", "POST", "HEAD", "OPTIONS"] }));
  app.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  app.get("/healthz", (_req, res) => { res.json({ status: "ok" }); });
  app.get("/readyz", (_req, res) => {
    const ready = isReady();
    res.status(ready ? 200 : 503).json({ status: ready ? "ready" : "unavailable" });
  });
  app.get("/api/sample", async (_req, res) => {
    if (!isReady()) {
      res.status(503).json({ error: "Database startup is in progress" });
      return;
    }
    try {
      const result = await pool.query("SELECT id, source, raw_text, created_at FROM deployment_samples WHERE id = $1", [sample.id]);
      if (!result.rowCount) {
        res.status(404).json({ error: "Synthetic record is missing" });
        return;
      }
      res.json(result.rows[0]);
    } catch (error) {
      console.error("Sample read failed", databaseErrorCode(error));
      res.status(503).json({ error: "Database read unavailable" });
    }
  });
  app.use("/api", intake(pool, isReady, worker.wake));
  app.use((_req, res) => { res.status(404).json({ error: "Route not found" }); });
  return app;
}
