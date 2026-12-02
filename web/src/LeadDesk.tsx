import { useEffect, useState } from "react";

const labels:Record<string,string>={ALL:"All",AUTO_QUALIFIED:"Auto-Qualified",NEEDS_REVIEW:"Needs Review",APPROVED:"Approved",REJECTED:"Rejected"};
type Fields=Record<string,string|number|string[]|boolean|null>;
type Snapshot={status:string;extracted:Fields;enrichment:Fields;routing_reason:string;trace:{step:string;detail:string}[]};
type Delivery={event_id:string;state:string;host:string|null;payload:Record<string,unknown>;attempts:{status?:number;finished_at?:string;started_at:string;error?:string;elapsed_ms?:number}[]};
type Detail=Snapshot & {lead_id:string;version:number;created_at:string;source:string;raw_text:string;initial:Snapshot;review_event:{action:string;edits:Fields;at:string}|null;deliveries:Delivery[]};
type Settings={configured:boolean;host:string|null};
type Listing={counts:Record<string,number>;total:number;page_size:number;leads:{lead_id:string;summary:string;contact:string;status:string}[]};
async function request<T>(url:string, init?:RequestInit):Promise<T>{
  const res=await fetch(url,{...init,signal:AbortSignal.any([AbortSignal.timeout(30000),...(init?.signal ? [init.signal] : [])])});
  const data=await res.json();
  if (!res.ok) throw new Error(data.error ?? "Request failed");
  return data;
}
function json(method:string,body:unknown):RequestInit{
  return {method,headers:{"Content-Type":"application/json"},body:JSON.stringify(body)};
}
function FieldsView({values}:{values:Fields}) {
  return <dl className="fields">{Object.entries(values).map(([k,v])=><div key={k}><dt>{k.replaceAll("_"," ")}</dt><dd>{Array.isArray(v) ? v.join(", ") || "None" : String(v ?? "Unspecified")}</dd></div>)}</dl>;
}
const editable=["contact_name","email","company_name","company_domain","budget","intent","urgency","summary"];

function LeadDetail({api,id,settings,refreshList}:{api:string;id:string;settings:Settings;refreshList:()=>void}){
  const [detail,setDetail]=useState<Detail>();
  const [edits,setEdits]=useState<Record<string,string>>({});
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[read,setRead]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    let timer:number|undefined;
    const load=async()=>{
      try {
        const data=await request<Detail>(api+"/api/leads/"+id,{signal:controller.signal});
        if(controller.signal.aborted) return;
        if(!data.initial){setError("Lead is still processing or unavailable.");return;}
        setDetail(data);
        if(data.deliveries.some(e=>["pending","sending"].includes(e.state))) timer=window.setTimeout(load,1200);
      } catch(err){if(!controller.signal.aborted)setError((err as Error).message);}
    };
    void load(); return ()=>{controller.abort();clearTimeout(timer);};
  },[api,id,read]);
  async function act(path:string,body:unknown){
    setBusy(true);setError("");
    try {
      await request(api+"/api/leads/"+id+"/"+path,json("POST",body));
      setEdits({});refreshList();
    } catch(err){setError((err as Error).message);}
    finally{setBusy(false);setRead(v=>v+1);}
  }
  if(!detail) return <p role="status">{error || "Loading lead…"}</p>;
  return <article className="detail"><h3>{labels[detail.status]}</h3><p>{detail.routing_reason}</p>
    <p className="meta">{detail.source} · {new Date(detail.created_at).toLocaleString()} · {id}</p>
    <h4>Original inquiry</h4><blockquote>{detail.raw_text}</blockquote>
    <details><summary>Original extraction and verification</summary><p>{labels[detail.initial.status]} · {detail.initial.routing_reason}</p><FieldsView values={detail.initial.extracted}/><FieldsView values={detail.initial.enrichment}/></details>
    <details open><summary>Current fields</summary><FieldsView values={detail.extracted}/></details>
    <details><summary>Current verification and trace</summary><FieldsView values={detail.enrichment}/><ol>{detail.trace.map((t,i)=><li key={i}><strong>{t.step}</strong> · {t.detail}</li>)}</ol></details>
    {detail.review_event && <details><summary>Review history</summary><p>{detail.review_event.action} · {new Date(detail.review_event.at).toLocaleString()}</p><FieldsView values={detail.review_event.edits}/></details>}
    {detail.status==="NEEDS_REVIEW" && <fieldset disabled={busy}><legend>Review lead</legend><div className="edit-fields">{editable.map(key=>{
      const value=edits[key] ?? String(detail.extracted[key] ?? "");
      const change=(v:string)=>setEdits(old=>({...old,[key]:v}));
      const options=key==="intent" ? ["SALES","PARTNERSHIP","SUPPORT","SPAM","UNKNOWN"] : key==="urgency" ? ["HIGH","MEDIUM","LOW"] : null;
      return <label key={key}>{key.replaceAll("_"," ")}{options ? <select value={value} onChange={e=>change(e.target.value)}>{options.map(v=><option key={v}>{v}</option>)}</select> :
        <input type={key==="email"?"email":"text"} value={value} onChange={e=>change(e.target.value)}/>}</label>;
    })}</div><div className="actions"><button onClick={()=>void act("review",{action:"approve",expected_version:detail.version,edits:Object.fromEntries(Object.entries(edits).map(([k,v])=>[k,v.trim() || null]))})}>Approve</button>
      <button onClick={()=>void act("review",{action:"reject",expected_version:detail.version})}>Reject</button></div></fieldset>}
    {detail.deliveries.map(e=><section key={e.event_id}><h4>Webhook delivery</h4>
      <p>{e.state.replaceAll("_"," ")}{(e.host ?? settings.host) && " · "+(e.host ?? settings.host)}</p>
      <ol>{e.attempts.map((a,i)=><li key={i}>{new Date(a.finished_at ?? a.started_at).toLocaleString()} · {a.status ? "HTTP "+a.status : a.error || "Sending"} {a.elapsed_ms != null && " · "+a.elapsed_ms+" ms"}</li>)}</ol>
      <details><summary>Event payload</summary><pre>{JSON.stringify(e.payload,null,2)}</pre></details>
      {(e.state==="failed" || (e.state==="not_configured" && settings.configured)) && <button disabled={busy} onClick={()=>void act("retry-webhook",{event_id:e.event_id,expected_attempts:e.attempts.length,host:e.host ?? settings.host})}>{e.state==="failed"?"Retry Webhook":"Send Webhook"}</button>}
    </section>)}
    {error && <p role="alert">{error}</p>}
  </article>;
}

export function LeadDesk({api,refresh,id,onSelect}:{api:string;refresh:number;id:string|null;onSelect:(id:string|null)=>void}){
  const [filter,setFilter]=useState("ALL"),[page,setPage]=useState(1),[reload,setReload]=useState(0);
  const [list,setList]=useState<Listing>(),[settings,setSettings]=useState<Settings>({configured:false,host:null});
  const [url,setUrl]=useState(""),[error,setError]=useState(""),[saving,setSaving]=useState(false);
  useEffect(()=>{
    const controller=new AbortController(); setError("");setList(undefined);
    Promise.all([request<Listing>(api+"/api/leads?status="+filter+"&page="+page,{signal:controller.signal}),
      request<Settings>(api+"/api/settings",{signal:controller.signal})]).then(([data,config])=>{
        if(!controller.signal.aborted){setList(data);setSettings(config);}
      }).catch(err=>{if(!controller.signal.aborted)setError(err.message);});
    return ()=>controller.abort();
  },[api,filter,page,reload,refresh]);
  async function save(value:string|null){
    setError("");setSaving(true);
    try{setSettings(await request<Settings>(api+"/api/settings",json("PUT",{webhook_url:value})));setUrl("");}
    catch(err){setError((err as Error).message);}finally{setSaving(false);}
  }
  return <section id="lead-desk" className="panel desk"><h2>Lead dashboard</h2>
    <div className="actions filters">{Object.entries(labels).map(([key,label])=><button key={key} aria-pressed={key===filter} onClick={()=>{setFilter(key);setPage(1);}}>{label}{list && " ("+list.counts[key]+")"}</button>)}</div>
    <div className="actions"><button onClick={()=>setReload(v=>v+1)}>Refresh leads</button><a href={api+"/api/export.csv?status="+filter}>Export filtered CSV</a></div>
    {list && <><ul className="lead-list">{list.leads.map(row=><li key={row.lead_id}><button onClick={()=>onSelect(row.lead_id)}>{row.summary || row.contact || row.lead_id}</button><span>{labels[row.status]}</span></li>)}</ul>
      {!list.total && <p>No completed leads in this filter.</p>}
      {(page>1 || list.total>list.page_size) && <div className="actions"><button disabled={page<=1} onClick={()=>setPage(page-1)}>Previous</button><span>Page {page}</span><button disabled={page*list.page_size>=list.total} onClick={()=>setPage(page+1)}>Next</button></div>}</>}
    {id && <><button onClick={()=>onSelect(null)}>Close detail</button><LeadDetail key={id} api={api} id={id} settings={settings} refreshList={()=>setReload(v=>v+1)}/></>}
    <details className="settings"><summary>Webhook settings</summary><p>{settings.host ? "Configured host · "+settings.host : "No receiver configured"}</p>
      <form onSubmit={e=>{e.preventDefault();void save(url);}}><label>Disposable receiver URL<input type="url" required autoComplete="off" value={url} onChange={e=>setUrl(e.target.value)}/></label>
        <div className="actions"><button disabled={saving}>Save receiver</button>{settings.configured && <button type="button" disabled={saving} onClick={()=>void save(null)}>Clear receiver</button>}</div></form></details>
    {error && <p role="alert">{error}</p>}
  </section>;
}
