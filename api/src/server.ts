import { Pool } from "pg";
import { createApp } from "./app.js";
import { Worker } from "./worker.js";
import { databaseErrorCode, migrate } from "./db.js";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("Set DATABASE_URL to a PostgreSQL connection string");
const pool = new Pool({ connectionString, max: 4, connectionTimeoutMillis: 5000, query_timeout: 10000 });
pool.on("error", (error) => console.error("Idle database connection failed", databaseErrorCode(error)));

let ready = false;
let closing = false;
const port = Number(process.env.PORT ?? 3000);
const worker = new Worker(pool);
const app = createApp(pool, () => ready, process.env.WEB_ORIGIN, worker);
const server = app.listen(port, "0.0.0.0", () => {
  console.info("API listening on port", port);
  migrate(pool).then(() => {
    if (!closing) {
      ready = true;
      worker.wake();
      console.info("Database migration complete");
    }
  }).catch((error) => {
    if (closing) return;
    console.error("Database bootstrap failed", databaseErrorCode(error));
    process.exitCode = 1;
    shutdown();
  });
});

function shutdown() {
  if (closing) return;
  closing = true;
  ready = false;
  const deadline = setTimeout(() => process.exit(process.exitCode ? 1 : 0), 15000);
  deadline.unref();
  const draining = worker.stop();
  server.close(async () => {
    await draining;
    await pool.end();
    clearTimeout(deadline);
  });
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
