import { useEffect, useState, type FormEvent } from "react";

type Row = { record:number; lead_id:string | null; duplicate:boolean; error:string | null; status:string | null; state:string; next_retry:string | null };
type Progress = { batch_id:string; total:number; terminal_count:number; complete:boolean; rows:Row[] };

export function BatchIntake({ api,onComplete,onSelect }: { api:string;onComplete:()=>void;onSelect:(id:string)=>void }) {
  const [id,setId] = useState(() => new URL(location.href).searchParams.get("batch"));
  const [progress,setProgress] = useState<Progress>();
  const [file,setFile] = useState<File>();
  const [error,setError] = useState("");
  const [sending,setSending] = useState(false);
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    let timer:number | undefined, active = false, finished = false, failures = 0;
    async function poll() {
      if (active || finished || controller.signal.aborted) return;
      window.clearTimeout(timer);
      active = true;
      try {
        const res = await fetch(api+"/api/batches/"+encodeURIComponent(id!), {
          signal:AbortSignal.any([controller.signal,AbortSignal.timeout(20000)]) });
        if (res.status === 404) { finished=true; throw new Error("Batch not found."); }
        if (!res.ok) throw new Error("Progress temporarily unavailable.");
        const data:Progress = await res.json();
        if (controller.signal.aborted) return;
        setProgress(data); setError(""); failures=0; finished=data.complete; if(finished) onComplete();
      } catch (err) {
        if (!controller.signal.aborted) { failures++; setError(err instanceof Error ? err.message : "Request failed"); }
      } finally {
        active=false;
        if (!finished && !controller.signal.aborted)
          timer=window.setTimeout(poll,Math.min(60000,(document.hidden ? 15000 : 2000)*2**Math.min(failures,4)));
      }
    }
    const visible = () => { if (!document.hidden) void poll(); };
    void poll();
    document.addEventListener("visibilitychange",visible);
    return () => { controller.abort(); window.clearTimeout(timer); document.removeEventListener("visibilitychange",visible); };
  },[id,api,onComplete]);

  async function submit(event:FormEvent) {
    event.preventDefault();
    if (!file) return;
    setSending(true); setError("");
    try {
      const body = new FormData(); body.append("file",file);
      const res=await fetch(api+"/api/batches",{method:"POST",body,signal:AbortSignal.timeout(90000)});
      const data=await res.json();
      if (!res.ok) throw new Error(data.error || "Upload failed");
      const url=new URL(location.href); url.searchParams.set("batch",data.batch_id); history.replaceState(null,"",url);
      setProgress(undefined); setId(data.batch_id);
    } catch (err) { setError(err instanceof Error ? err.message : "Upload failed"); }
    finally { setSending(false); }
  }
  return <section className="panel batch"><h2>CSV batch</h2>
    <p>Include source and raw_text columns. You can also include external_id. Up to 100 records and 1 MiB per file.</p>
    <form onSubmit={submit}><label htmlFor="csv-upload">CSV file</label>
      <input id="csv-upload" type="file" accept=".csv,text/csv" required onChange={e=>setFile(e.target.files?.[0])}/>
      <button disabled={!file || sending}>{sending ? "Uploading…" : "Upload CSV"}</button></form>
    {error && <p role="alert">{error}</p>}
    {progress && <><p role="status">{progress.terminal_count} of {progress.total} finished</p>
      <div className="batch-table"><table><thead><tr><th>Record</th><th>Progress</th><th>Outcome</th></tr></thead>
        <tbody>{progress.rows.map(row=><tr key={row.record}><td>{row.record}</td>
          <td>{row.duplicate && "Duplicate · "}{row.state}{row.state==="waiting" && row.next_retry && " until "+new Date(row.next_retry).toLocaleTimeString()}</td>
          <td>{row.error || (row.status && <button onClick={()=>onSelect(row.lead_id!)}>{row.status}</button>) || "Pending"}</td></tr>)}</tbody></table></div>
    </>}
  </section>;
}
