import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createApp } from "../../dist/app.js";
import { migrate } from "../../dist/db.js";

const origin = "https://dashboard.example";
test("liveness, readiness gate, anonymous access and CORS", async t => {
  let ready = false;
  const pool = { query: () => { throw new Error("unexpected read"); } };
  const server = createApp(pool, () => ready, origin).listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  assert.equal((await fetch(url + "/healthz")).status, 200);
  assert.equal((await fetch(url + "/readyz")).status, 503);
  assert.equal((await fetch(url + "/api/sample")).status, 503);
  ready = true;
  assert.equal((await fetch(url + "/readyz")).status, 200);
  const post = (body, type = "application/json") => fetch(url + "/api/ingest", {
    method: "POST", headers: { "Content-Type": type }, body,
  });
  for (const raw_text of [undefined, " ", null, 100, "", "x".repeat(6001)]) {
    const response = await post(JSON.stringify({ raw_text }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).field, "raw_text");
  }
  assert.equal((await post("bad json")).status, 400);
  assert.equal((await post("plain text", "text/plain")).status, 415);
  assert.equal((await post(JSON.stringify({ raw_text: "a".repeat(70000) }))).status, 413);
  for (const allowed of [origin, "http://localhost:5173"]) {
    const preflight = await fetch(url + "/api/sample", { method: "OPTIONS", headers: {
      Origin: allowed, "Access-Control-Request-Method": "GET",
    } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), allowed);
  }
  const foreign = await fetch(url + "/healthz", { headers: { Origin: "https://unknown.example" } });
  assert.equal(foreign.headers.get("access-control-allow-origin"), null);
});

test("bootstrap bounds transient retries and fails fast on permanent errors", async () => {
  for (const [code, attempts] of [["ECONNREFUSED", 3], ["28P01", 1], ["42601", 1]]) {
    let calls = 0;
    const pool = { connect: async () => {
      calls++;
      throw Object.assign(new Error("fixture"), { code });
    } };
    await assert.rejects(migrate(pool), { code });
    assert.equal(calls, attempts);
  }
});

test("lost commit acknowledgement rechecks version on a fresh connection", async () => {
  let committed = false;
  let inserts = 0;
  let connects = 0;
  const pool = { connect: async () => {
    connects++;
    return {
      query: async sql => {
        if (sql.startsWith("SELECT 1 FROM schema_migrations")) return { rowCount: committed ? 1 : 0 };
        if (sql.startsWith("INSERT INTO deployment_samples")) inserts++;
        if (sql === "COMMIT" && !committed) {
          committed = true;
          throw Object.assign(new Error("lost reply"), { code: "ECONNRESET" });
        }
      },
      release() {},
    };
  } };
  await migrate(pool);
  assert.equal(connects, 2);
  assert.equal(inserts, 1);
});

test("concurrent migrations and restart preserve one stored sample", {
  skip: !process.env.TEST_DATABASE_URL && "Set TEST_DATABASE_URL to a disposable PostgreSQL database",
}, async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  const admin = new Pool({ connectionString });
  const schema = "m1_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString, options: "-c search_path=" + schema });
  try {
    await admin.query("CREATE SCHEMA " + schema);
    await Promise.all([migrate(pool), migrate(pool)]);
    const read = () => pool.query("SELECT * FROM deployment_samples");
    const before = await read();
    await migrate(pool);
    assert.equal(before.rowCount, 1);
    assert.equal(before.rows[0].id, "demo-001");
    assert.deepEqual((await read()).rows, before.rows);
    assert.deepEqual((await pool.query("SELECT version FROM schema_migrations ORDER BY version")).rows, [{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }]);
  } finally {
    await pool.end();
    try { await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); }
    finally { await admin.end(); }
  }
});
