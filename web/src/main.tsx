import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";
import { Intake } from "./Intake";
import { BatchIntake } from "./BatchIntake";
import { LeadDesk } from "./LeadDesk";

type Sample = { id: string; source: string; raw_text: string; created_at: string };
type Check = "Checking" | "Waiting" | "Healthy" | "Ready" | "Unavailable";
type Snapshot = { health: Check; readiness: Check; sample?: Sample; checked?: Date; error?: string };
const initial: Snapshot = { health: "Checking", readiness: "Waiting" };
const api = (import.meta.env.VITE_API_BASE_URL || (import.meta.env.DEV ? "http://localhost:3000" : "")).replace(/\/$/, "");

async function get(path: string, signal: AbortSignal) {
  if (!api) throw new Error("Set VITE_API_BASE_URL and rebuild the dashboard.");
  const response = await fetch(api + path, { signal: AbortSignal.any([signal, AbortSignal.timeout(14000)]) });
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}.`);
  return response.json();
}

function Status({ value }: { value: Check }) {
  return <span className="status" data-state={value}><i aria-hidden="true" />{value}</span>;
}

function Dashboard() {
  const [lead,setLead]=useState<string|null>(null);
  const [revision,setRevision]=useState(0);
  const refreshLeads=useCallback(()=>setRevision(n=>n+1),[]);
  const selectLead=(id:string|null)=>{
    setLead(id);
    if(id) document.getElementById("lead-desk")?.scrollIntoView();
  };
  const [snapshot, setSnapshot] = useState<Snapshot>(initial);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    async function check() {
      setBusy(true);
      setSnapshot(initial);
      for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
        let health: Check = "Checking";
        let readiness: Check = "Waiting";
        try {
          if ((await get("/healthz", signal)).status !== "ok") throw new Error("Unexpected health response.");
          health = "Healthy";
          readiness = "Checking";
          if (!signal.aborted) setSnapshot({ health, readiness });
          if ((await get("/readyz", signal)).status !== "ready") throw new Error("Database startup is in progress.");
          readiness = "Ready";
          const sample: Sample = await get("/api/sample", signal);
          if (!signal.aborted) setSnapshot({ health, readiness, sample, checked: new Date() });
          break;
        } catch (error) {
          if (signal.aborted) return;
          if (attempt < 2 && api) {
            await new Promise(resolve => window.setTimeout(resolve, 1800 * (attempt + 1)));
            continue;
          }
          setSnapshot({ health: health === "Checking" ? "Unavailable" : health,
            readiness: readiness === "Checking" ? "Unavailable" : readiness,
            error: error instanceof Error ? error.message : "Request failed.", checked: new Date() });
          break;
        }
      }
      if (!signal.aborted) setBusy(false);
    }
    void check();
    return () => controller.abort();
  }, [refresh]);
  const record = snapshot.sample;
  return <>
    <header><div className="shell brand"><span className="mark" aria-hidden="true"><i /><i /><i /></span>Lead intake</div></header>
    <main className="shell">
      <Intake api={api} onComplete={refreshLeads} onSelect={selectLead} />
      <BatchIntake api={api} onComplete={refreshLeads} onSelect={selectLead} />
      <LeadDesk api={api} refresh={revision} id={lead} onSelect={selectLead} />
      <div className="intro"><div><h2>Service dashboard</h2><p>API availability and the latest database check.</p></div>
        <button disabled={busy} onClick={() => setRefresh(n => n + 1)}>{busy ? "Checking…" : "Refresh checks"}</button></div>
      <div className="grid" aria-live="polite">
        <section className="panel"><h2>Service checks</h2>
          <div className="row"><div><h3>API health</h3><code>/healthz</code></div><Status value={snapshot.health} /></div>
          <div className="row"><div><h3>Database readiness</h3><code>/readyz</code></div><Status value={snapshot.readiness} /></div>
          <p className="meta">{snapshot.checked ? "Checked at " + snapshot.checked.toLocaleTimeString() : "Connecting to the API…"}</p>
        </section>
        <section className="panel record"><h2>Synthetic record</h2>
          {record ? <><blockquote>{record.raw_text}</blockquote><dl>
            <div><dt>Record ID</dt><dd>{record.id}</dd></div><div><dt>Source</dt><dd>{record.source}</dd></div>
            <div><dt>Stored at</dt><dd><time dateTime={record.created_at}>{new Date(record.created_at).toLocaleString()}</time></dd></div>
          </dl></> : <p>{busy ? "Waiting for the database read…" : "Record could not be loaded."}</p>}
        </section>
      </div>
      {snapshot.error && <p role="alert">Check failed. {snapshot.error}</p>}
    </main>
  </>;
}

createRoot(document.getElementById("root")!).render(<Dashboard />);
