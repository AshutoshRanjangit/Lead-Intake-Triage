import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Pool } from "pg";
import { migrate } from "../../dist/db.js";
import { createApp } from "../../dist/app.js";
import { readCsv } from "../../dist/csv.js";
import { Worker } from "../../dist/worker.js";
import { enqueue } from "../../dist/queue.js";
import { pacedExtract, Deferred, Exhausted } from "../../dist/quota.js";

test("CSV keeps record numbers across quoted newlines, wrong widths and ambiguous tails", () => {
  const prefix = '\uFEFFraw_text,source\r\n\r\n"Hello, ""Mira""\r\nnext line",email\r\nbad,form,extra\r\nvalid,dm\r\n';
  for (const tail of ['"unterminated', '"'+ 'x'.repeat(33000)]) {
    const rows = readCsv(Buffer.from(prefix+tail));
    assert.deepEqual(rows.map(r=>r.record),[2,3,4,5]);
    assert.equal(rows[0].lead.raw_text,'Hello, "Mira"\r\nnext line');
    assert.match(rows[1].error,/number of fields/);
    assert.equal(rows[2].lead.source,"dm");
    assert.match(rows[3].error,/lines 7–7/);
  }
  assert.throws(()=>readCsv(Buffer.from("raw_text,raw_text\nfoo,bar")),/headers/);
  assert.throws(()=>readCsv(Buffer.from("raw_text,source\n"+"x,email\n".repeat(101))),/100/);
});

test("mixed batch, cross-channel duplicates, terminal failure, quota restart and lease recovery", {
  skip: !process.env.TEST_DATABASE_URL && "Set TEST_DATABASE_URL to a disposable PostgreSQL database",
}, async t => {
  const connectionString = process.env.TEST_DATABASE_URL;
  const admin = new Pool({connectionString});
  const schema = "m3_"+randomUUID().replaceAll("-","");
  await admin.query("CREATE SCHEMA "+schema);
  const pool = new Pool({connectionString,options:"-c search_path="+schema});
  let calls=0, active=0, peak=0;
  async function processLead(job) {
    calls++; active++; peak=Math.max(peak,active);
    try {
      await sleep(20);
      return {status:"NEEDS_REVIEW",extracted:{},enrichment:{},routing_reason:"fixture",trace:[]};
    } finally { active--; }
  }
  const worker=new Worker(pool,processLead);
  const server=createApp(pool,()=>true,undefined,worker).listen(0,"127.0.0.1");
  t.after(async ()=>{
    await new Promise(resolve=>server.close(resolve));
    await worker.stop(); await pool.end();
    await admin.query("DROP SCHEMA "+schema+" CASCADE"); await admin.end();
  });
  await once(server,"listening");
  await migrate(pool);
  const url="http://127.0.0.1:"+server.address().port+"/api";
  async function upload(csv) {
    const form=new FormData(); form.append("file",new Blob([csv]),"batch.csv");
    const res=await fetch(url+"/batches",{method:"POST",body:form});
    assert.equal(res.status,202); return (await res.json()).batch_id;
  }
  async function waitBatch(id) {
    for(let i=0;i<150;i++) {
      const batch=await(await fetch(url+"/batches/"+id)).json();
      if(batch.complete) return batch;
      await sleep(80);
    }
    assert.fail("Batch did not complete");
  }
  const texts=Array.from({length:42},(_,i)=>"email,Inquiry "+i);
  const id=await upload(["source,raw_text",...texts,...texts.slice(0,4),"bad,x","form,","extra,form,row","dm"].join("\n"));
  const batch=await waitBatch(id);
  assert.equal(batch.total,50); assert.equal(batch.terminal_count,50);
  assert.equal(batch.rows.filter(r=>r.duplicate).length,4);
  assert.equal(batch.rows.filter(r=>r.state==="invalid").length,4);
  assert.equal(calls,42); assert.equal(peak,2);
  const post=await fetch(url+"/ingest",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({raw_text:" Inquiry 0 "})});
  assert.equal(post.status,200); assert.equal((await post.json()).lead_id,batch.rows[0].lead_id);
  // Stop the owner before installing the interrupted lease fixture.
  await worker.stop();
  const legacy=await enqueue(pool,{raw_text:"Interrupted single lead"},"interactive");
  const stale=randomUUID();
  await pool.query("UPDATE leads SET claim_token=$1, expires_at=now()+interval '350 milliseconds' WHERE id=$2",[stale,legacy.id]);
  const reboot=new Worker(pool,processLead);
  try {
    reboot.wake();
    for(let i=0;i<80;i++) {
      if ((await pool.query("SELECT result FROM leads WHERE id=$1",[legacy.id])).rows[0].result) break;
      await sleep(100);
    }
    assert.equal(calls,43);
    const finished=await pool.query("SELECT result FROM leads WHERE id=$1",[legacy.id]);
    assert.equal(finished.rows[0].result.lead_id,legacy.id);
    assert.equal((await pool.query("UPDATE leads SET failure='stale' WHERE id=$1 AND claim_token=$2",[legacy.id,stale])).rowCount,0);
  } finally { await reboot.stop(); }

  const failed=await enqueue(pool,{raw_text:"Failed lead"},"interactive");
  await pool.query("UPDATE leads SET failure='Processing failed' WHERE id=$1",[failed.id]);
  const failedBatch=await waitBatch(await upload("source,raw_text\nemail,Failed lead"));
  assert.equal(failedBatch.rows[0].state,"failed"); assert.equal(failedBatch.rows[0].duplicate,true);

  const model=process.env.GROQ_MODEL || "openai/gpt-oss-20b";
  await pool.query("INSERT INTO groq_cooldown VALUES($1,now()+interval '30 seconds')",[model]);
  await assert.rejects(pacedExtract(pool,legacy.id)("Waiting"),Deferred);
  await pool.query("UPDATE groq_cooldown SET until_at=now()-interval '1 second'");
  await pool.query("INSERT INTO groq_usage(model,lead_id,estimate) VALUES($1,$2,100),($1,$2,100)",[model,legacy.id]);
  await assert.rejects(pacedExtract(pool,legacy.id)("Budget"),Exhausted);
  const newId=randomUUID();
  await pool.query("INSERT INTO groq_usage(model,lead_id,estimate) VALUES($1,$2,7000)",[model,randomUUID()]);
  const oldTpm=process.env.GROQ_TPM;
  try {
    process.env.GROQ_TPM="8000";
    await assert.rejects(pacedExtract(pool,newId)("Token window"),Deferred);
    const blocked=await pool.query("SELECT count(*)::int AS n FROM groq_usage WHERE lead_id=$1",[newId]);
    assert.equal(blocked.rows[0].n,0);
  } finally {
    if (oldTpm === undefined) delete process.env.GROQ_TPM;
    else process.env.GROQ_TPM=oldTpm;
  }
});
