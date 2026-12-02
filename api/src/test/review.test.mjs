import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import express from "express";
import { Pool } from "pg";
import { parse } from "csv-parse/sync";
import { migrate } from "../../dist/db.js";
import { enqueue } from "../../dist/queue.js";
import { reviewRoutes } from "../../dist/review.js";
import { createApp } from "../../dist/app.js";
import { claimDelivery, deliver } from "../../dist/outbox.js";
import { Worker } from "../../dist/worker.js";
import { setTimeout as delay } from "node:timers/promises";
import { validateWebhook, sendWebhook, DestinationError } from "../../dist/network.js";

test("settings guard rejects disallowed schemes, ports, credentials and IP literals", async()=>{
  for (const value of ["file:///tmp/file","http://127.0.0.1","https://u:p@receiver.example","https://receiver.example:8080","http://[::1]","invalid"])
    await assert.rejects(validateWebhook(value),DestinationError);
});

test("review, filtered export and immutable webhook delivery across failures",{
  skip:!process.env.TEST_DATABASE_URL && "Requires disposable PostgreSQL"
},async t=>{
  const connectionString=process.env.TEST_DATABASE_URL, schema="m4_"+randomUUID().replaceAll("-","");
  const admin=new Pool({connectionString});
  await admin.query("CREATE SCHEMA "+schema);
  const pool=new Pool({connectionString,options:"-c search_path="+schema});
  t.after(async()=>{await pool.end();await admin.query("DROP SCHEMA "+schema+" CASCADE");await admin.end();});
  await migrate(pool);
  const received=[];
  let receiverStatus=204, loseResponse=false, invalidNow=false;
  const receiver=http.createServer(async(req,res)=>{
    let raw="";for await(const chunk of req) raw+=chunk;
    received.push({path:req.url,id:req.headers["x-leadtriage-event-id"],type:req.headers["content-type"],raw});
    if(loseResponse){res.destroy();return;}
    res.writeHead(receiverStatus,{"Location":"/ignored"});res.end();
  }).listen(0,"127.0.0.1");
  await once(receiver,"listening"); t.after(()=>new Promise(r=>receiver.close(r)));
  // Substitute the resolver only for this controlled loopback receiver.
  const check=async value=>{
    const url=new URL(value);
    if(invalidNow || url.hostname!=="receiver.example") throw new DestinationError();
    url.port=String(receiver.address().port);
    return {url,addresses:[{address:"127.0.0.1",family:4}]};
  };
  const send=(url,body,id)=>sendWebhook(url,body,id,check);
  let checks=0;
  const app=express();
  app.use("/api",reviewRoutes(pool,()=>{},{
    validateWebhook:check,
    enrich:async(_lead,trace)=>{checks++;trace.push({step:"Website",detail:"timeout"});return {enrichment:{website_live:false,enrichment_errors:["Website: timeout"]}};}
  }));
  app.use(createApp(pool,()=>true));
  const server=app.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(()=>new Promise(r=>server.close(r)));
  const base="http://127.0.0.1:"+server.address().port+"/api";
  const get=async path=>(await fetch(base+path)).json();
  const mutate=(path,body,method="POST")=>fetch(base+path,{method,headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  async function seed(status,summary) {
    const {id}=await enqueue(pool,{raw_text:summary},"interactive");
    const result={lead_id:id,status,extracted:{email:"demo@gmail.com",company_name:null,company_domain:null,contact_name:null,
      budget:null,summary,intent:"SALES",urgency:"LOW",confidence_score:.8,missing_fields:["contact_name","company_name","company_domain","budget"]},
      enrichment:{website_live:true},routing_reason:"Initial decision",trace:[]};
    await pool.query("UPDATE leads SET result=$2 WHERE id=$1",[id,result]);
    return id;
  }
  async function dispatch(){
    const job=await claimDelivery(pool);assert.ok(job);
    assert.equal(await claimDelivery(pool),undefined);
    await deliver(pool,job,send);
  }
  const setting=value=>mutate("/settings",{webhook_url:value},"PUT");
  const first="http://receiver.example/private-token?key=secret", second="http://receiver.example/changed";
  const auto=await seed("AUTO_QUALIFIED"," =SUM(1,2)");
  let event=(await get("/leads/"+auto)).deliveries[0];
  assert.equal(event.state,"not_configured");
  assert.equal((await setting(first)).status,200);
  assert.equal((await setting("http://invalid.example")).status,400);
  assert.deepEqual(await get("/settings"),{configured:true,host:"receiver.example"});
  assert.equal(received.length,0);
  const retry=(lead,event,host)=>mutate("/leads/"+lead+"/retry-webhook",{event_id:event.event_id,expected_attempts:event.attempts.length,host});
  const binds=await Promise.all([retry(auto,event,"receiver.example"),retry(auto,event,"receiver.example")]);
  assert.deepEqual(binds.map(r=>r.status).sort(),[202,409]);
  receiverStatus=302; await dispatch();
  assert.equal(received.length,1);
  event=(await get("/leads/"+auto)).deliveries[0];
  assert.equal(event.state,"failed");assert.equal(event.attempts[0].status,302);
  assert.equal((await setting(second)).status,200);
  assert.equal((await retry(auto,event)).status,202);
  invalidNow=true; await dispatch();invalidNow=false;
  assert.equal(received.length,1);
  event=(await get("/leads/"+auto)).deliveries[0];
  assert.equal(event.state,"failed");
  assert.equal((await retry(auto,event)).status,202);
  loseResponse=true;await dispatch();loseResponse=false;
  event=(await get("/leads/"+auto)).deliveries[0];
  assert.equal(event.state,"failed");
  assert.equal((await retry(auto,event)).status,202);
  receiverStatus=204;await dispatch();
  assert.equal(received.length,3);
  assert.deepEqual(received[0],received[1]);assert.deepEqual(received[0],received[2]);
  assert.equal(received[0].path,"/private-token?key=secret");
  assert.equal(received[0].type,"application/json");
  const detail=await get("/leads/"+auto);
  assert.ok(!JSON.stringify(detail).includes("private-token"));
  assert.equal(detail.deliveries[0].state,"delivered");
  assert.equal(JSON.parse(received[0].raw).event_type,"lead.auto_qualified");

  const automatic=await seed("AUTO_QUALIFIED","Qualified with receiver configured");
  const outboxWorker=new Worker(pool,undefined,(db,job)=>deliver(db,job,send));
  try {
    outboxWorker.wake();
    for(let i=0;i<80;i++) {
      if ((await get("/leads/"+automatic)).deliveries[0].state==="delivered") break;
      await delay(50);
    }
    assert.equal((await get("/leads/"+automatic)).deliveries[0].state,"delivered");
    const automaticBody=JSON.parse(received.at(-1).raw);
    assert.equal(automaticBody.lead_id,automatic);assert.equal(automaticBody.event_type,"lead.auto_qualified");
  } finally {await outboxWorker.stop();}

  const pending=await enqueue(pool,{raw_text:"Still processing"},"csv");
  const id=await seed("NEEDS_REVIEW","Please send pricing");
  const review=(id,action,extra={})=>mutate("/leads/"+id+"/review",{action,expected_version:1,...extra});
  assert.equal((await review(id,"approve",{edits:{email:"invalid"}})).status,400);
  const initial=await get("/leads/"+id);
  const actions=await Promise.all([review(id,"approve",{edits:{company_domain:"example.org"}}),review(id,"approve",{edits:{company_domain:"example.org"}})]);
  assert.deepEqual(actions.map(r=>r.status).sort(),[200,409]);
  const approved=await get("/leads/"+id);
  assert.equal(approved.status,"APPROVED");assert.equal(approved.version,2);
  assert.equal(approved.enrichment.website_live,false);
  assert.ok(!approved.extracted.missing_fields.includes("company_domain"));
  assert.deepEqual(approved.initial,initial.initial);
  assert.equal((await review(id,"reject")).status,409);
  assert.equal(approved.deliveries.length,1);
  await dispatch();
  const body=JSON.parse(received.at(-1).raw);
  assert.equal(body.event_id,received.at(-1).id);
  assert.equal(body.event_type,"lead.approved");assert.equal(body.extracted.company_domain,"example.org");
  assert.equal(body.enrichment.website_live,false);assert.equal(received.at(-1).path,"/changed");
  const duplicate=await mutate("/ingest",{raw_text:"Please send pricing"});
  assert.equal(duplicate.status,200);assert.deepEqual(await duplicate.json(),initial.initial);
  const beforeChecks=checks;
  const rejected=await seed("NEEDS_REVIEW","Reject me");
  assert.equal((await review(rejected,"reject")).status,200);
  assert.equal(checks,beforeChecks);assert.equal((await get("/leads/"+rejected)).deliveries.length,0);
  await setting(null);
  const secondAuto=await seed("AUTO_QUALIFIED","Unconfigured");
  assert.equal((await get("/leads/"+secondAuto)).deliveries[0].state,"not_configured");
  for(let i=0;i<22;i++) await seed("NEEDS_REVIEW","Inquiry "+i);
  for(const status of ["ALL","AUTO_QUALIFIED","NEEDS_REVIEW","APPROVED","REJECTED"]){
    const prefix="/leads?status="+status+"&page=";
    const list=await get(prefix+"1"); const leads=list.leads;
    for(let page=2;(page-1)*list.page_size<list.total;page++) leads.push(...(await get(prefix+page)).leads);
    const csv=await(await fetch(base+"/export.csv?status="+status)).text();
    const records=parse(csv,{columns:true,skip_empty_lines:true});
    assert.deepEqual(records.map(r=>r.lead_id),leads.map(r=>r.lead_id));
    assert.equal(records.length,list.counts[status]);assert.ok(!records.some(r=>r.lead_id===pending.id));
    if(status==="AUTO_QUALIFIED") assert.equal(records.find(r=>r.lead_id===auto).summary,"' =SUM(1,2)");
    if(status!=="ALL") assert.ok(records.every(r=>r.status===status));
  }
});
