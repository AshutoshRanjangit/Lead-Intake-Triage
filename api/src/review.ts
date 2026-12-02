import express from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { businessFields, type Lead } from "./extract.js";
import { enrich } from "./triage.js";
import { DestinationError, validateWebhook } from "./network.js";

const text = z.string().trim().min(1).max(500).refine(s=>!s.includes("\0"));
const email = z.email().max(254).transform(s=>{
  const [local,domain]=s.split("@");
  return local+"@"+domain.toLowerCase();
});
const domain = z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i).transform(s=>s.toLowerCase());
const edits = z.strictObject({
  contact_name:text.nullable(), email:email.nullable(), company_name:text.nullable(), company_domain:domain.nullable(),
  budget:text.nullable(), intent:z.enum(["SALES","PARTNERSHIP","SUPPORT","SPAM","UNKNOWN"]), urgency:z.enum(["HIGH","MEDIUM","LOW"]), summary:text,
}).partial();
const version=z.number().int().positive();
const review=z.discriminatedUnion("action",[
  z.strictObject({action:z.literal("approve"),expected_version:version,edits:edits.optional()}),
  z.strictObject({action:z.literal("reject"),expected_version:version}),
]);
const statuses=z.enum(["ALL","AUTO_QUALIFIED","NEEDS_REVIEW","APPROVED","REJECTED"]);
const current="coalesce(reviewed,result)";
const completed="result IS NOT NULL";
const filter=completed+" AND ($1='ALL' OR "+current+"->>'status'=$1)";
const columns="id AS lead_id,source,created_at,"+current+" AS data";
const order=" ORDER BY created_at DESC,id";
const csvFields=["lead_id","source","created_at","status",...businessFields,"intent","urgency","summary","confidence_score","domain_valid","is_free_email","website_live","website_status_code","website_title","routing_reason"];
function cell(value:unknown) {
  let s=String(value ?? "");
  if (/^[\s\uFEFF]*[=+@-]|^[ \uFEFF]*[\x00-\x1f]/u.test(s)) s="'"+s;
  return '"'+s.replaceAll('"','""')+'"';
}
const host=(url:string|null)=>url ? new URL(url).hostname : null;

export function reviewRoutes(pool:Pool,wake:()=>void,services={validateWebhook,enrich}) {
  const router=express.Router();
  const json=express.json({limit:"64kb"});
  let recent:number[]=[];
  router.use(["/leads","/settings"],(req,res,next)=>{
    if (req.method==="POST" || req.method==="PUT") {
      if (!req.is("application/json")) {res.status(415).json({error:"Expected application/json"});return;}
      recent=recent.filter(t=>t>Date.now()-60000);
      if(recent.length>=60){res.set("Retry-After","60").status(429).json({error:"Too many requests"});return;}
      recent.push(Date.now());
    }
    next();
  });
  router.param("id",(req,res,next,id)=>{
    if (!z.uuid().safeParse(id).success) { res.status(404).json({error:"Unknown lead"}); return; }
    next();
  });

  router.get(["/leads","/export.csv"],async(req,res)=>{
    const parsed=statuses.safeParse(req.query.status ?? "ALL");
    if (!parsed.success) {res.status(400).json({error:"Unknown status"}); return;}
    if (req.path==="/export.csv") {
      const {rows}=await pool.query("SELECT "+columns+" FROM leads WHERE "+filter+order,[parsed.data]);
      const records=rows.map(({lead_id,source,created_at,data})=>{
        const fields={lead_id,source,created_at:created_at.toISOString(),...data,...data.extracted,...data.enrichment};
        return csvFields.map(key=>cell(fields[key])).join(",");
      });
      res.attachment("leads-"+parsed.data.toLowerCase()+".csv").type("text/csv").send([csvFields.join(","),...records,""].join("\r\n"));
      return;
    }
    const page=Number(req.query.page ?? 1);
    if (!Number.isSafeInteger(page) || page<1 || page>1000000) {res.status(400).json({error:"Invalid page"});return;}
    const pageSize=20;
    const {rows}=await pool.query("SELECT "+columns+" FROM leads WHERE "+filter+order+" LIMIT $2 OFFSET $3",[parsed.data,pageSize,(page-1)*pageSize]);
    const counts:Record<string,number>={ALL:0,AUTO_QUALIFIED:0,NEEDS_REVIEW:0,APPROVED:0,REJECTED:0};
    for(const row of (await pool.query("SELECT "+current+"->>'status' AS status,count(*)::int AS n FROM leads WHERE "+completed+" GROUP BY 1")).rows){
      counts[row.status]=row.n; counts.ALL+=row.n;
    }
    res.json({page,page_size:pageSize,total:counts[parsed.data],counts,leads:rows.map(({data,...row})=>({...row,status:data.status,summary:data.extracted.summary,contact:data.extracted.email}))});
  });

  router.get("/leads/:id",async(req,res)=>{
    const {rows:[lead]}=await pool.query("SELECT id,source,raw_text,external_id,created_at,result,reviewed,version,review_event,failure FROM leads WHERE id=$1",[req.params.id]);
    if (!lead) {res.status(404).json({error:"Unknown lead"});return;}
    if (!lead.result) {res.json({lead_id:lead.id,processing:!lead.failure,error:lead.failure});return;}
    const {result,reviewed,review_event,failure,id,...metadata}=lead;
    const {rows}=await pool.query("SELECT event_id,payload,state,attempts,destination FROM webhook_deliveries WHERE lead_id=$1 ORDER BY version",[id]);
    res.json({...metadata,...(reviewed ?? result),initial:result,review_event,deliveries:rows.map(({destination,...event})=>({...event,host:host(destination)}))});
  });

  router.post("/leads/:id/review",json,async(req,res)=>{
    const parsed=review.safeParse(req.body);
    if (!parsed.success) {res.status(400).json({error:"Invalid review",field:parsed.error.issues[0].path.join(".")});return;}
    const body=parsed.data;
    const {rows:[row]}=await pool.query("SELECT version,"+current+" AS data FROM leads WHERE id=$1",[req.params.id]);
    if (!row) {res.status(404).json({error:"Unknown lead"});return;}
    if (row.version!==body.expected_version || row.data?.status!=="NEEDS_REVIEW") {res.status(409).json({error:"Review is out of date"});return;}
    const changes=body.action==="approve" ? body.edits ?? {} : {};
    const extracted:Lead={...row.data.extracted,...changes};
    extracted.missing_fields=businessFields.filter(key=>extracted[key]===null);
    let enrichment=row.data.enrichment;
    const trace=[...row.data.trace];
    if (body.action==="approve" && (extracted.email!==row.data.extracted.email || extracted.company_domain!==row.data.extracted.company_domain)) {
      enrichment=(await services.enrich(extracted,trace)).enrichment;
    }
    const status=body.action==="approve" ? "APPROVED" : "REJECTED";
    const routing_reason=body.action==="approve" ? "Approved by reviewer." : "Rejected by reviewer.";
    trace.push({step:"Human review",detail:routing_reason});
    const snapshot={...row.data,status,extracted,enrichment,routing_reason,trace};
    const event={action:body.action,edits:changes,at:new Date().toISOString(),previous_version:row.version};
    // The outbox trigger and audit update commit in the same fenced statement.
    const saved=await pool.query("UPDATE leads SET reviewed=$3,review_event=$4,version=version+1 WHERE id=$1 AND version=$2 AND "+current+"->>'status'='NEEDS_REVIEW' RETURNING version",
      [req.params.id,row.version,snapshot,event]);
    if (!saved.rowCount) {res.status(409).json({error:"Another review was saved"});return;}
    if(status==="APPROVED") wake();
    res.json({...snapshot,version:saved.rows[0].version});
  });

  router.get("/settings",async(_req,res)=>{
    const {rows:[settings]}=await pool.query("SELECT destination FROM webhook_settings WHERE id");
    res.json({configured:!!settings.destination,host:host(settings.destination)});
  });
  router.put("/settings",json,async(req,res)=>{
    const parsed=z.strictObject({webhook_url:z.string().trim().min(1).max(2048).nullable()}).safeParse(req.body);
    if (!parsed.success) {res.status(400).json({error:"Expected webhook_url or null"});return;}
    const value=parsed.data.webhook_url;
    if (value) {
      try {await services.validateWebhook(value);}
      catch(err) {
        const invalid=err instanceof DestinationError || (err as NodeJS.ErrnoException).code==="ENOTFOUND";
        res.status(invalid ? 400 : 503).json({error:invalid ? "Destination is not allowed" : "DNS unavailable; retry later"});return;
      }
    }
    await pool.query("UPDATE webhook_settings SET destination=$1 WHERE id",[value]);
    res.json({configured:!!value,host:host(value)});
  });

  router.post("/leads/:id/retry-webhook",json,async(req,res)=>{
    const parsed=z.strictObject({event_id:z.uuid(),expected_attempts:z.number().int().nonnegative(),host:z.string().optional()}).safeParse(req.body);
    if (!parsed.success) {res.status(400).json({error:"Invalid delivery request"});return;}
    const {rows:[settings]}=await pool.query("SELECT destination FROM webhook_settings WHERE id");
    const destination=settings.destination;
    const {event_id,expected_attempts}=parsed.data;
    const saved=await pool.query(
      "UPDATE webhook_deliveries SET state='pending',destination=coalesce(destination,$4) "+
      "WHERE lead_id=$1 AND event_id=$2 AND jsonb_array_length(attempts)=$3 "+
      "AND (state='failed' OR (state='not_configured' AND $5 AND $4=(SELECT destination FROM webhook_settings WHERE id)))",
      [req.params.id,event_id,expected_attempts,destination,!!destination && parsed.data.host===host(destination)]);
    if (!saved.rowCount) {res.status(409).json({error:"Delivery or destination changed. Refresh the lead."});return;}
    wake(); res.status(202).json({event_id,state:"pending"});
  });
  return router;
}
