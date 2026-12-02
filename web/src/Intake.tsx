import { useState, type FormEvent } from "react";

const presets = [
  { label: "Business inquiry", source: "email", text: "Hi, I'm Mira from Example Studio. Please send pricing for 12 seats. Our budget is $8k/month. Contact Mira@mozilla.org." },
  { label: "Incomplete inquiry", source: "dm", text: "Hi! Could you share a bit more about pricing? My email is demo.triage@gmail.com." },
  { label: "Spam", source: "form", text: "Congratulations! You won a free casino jackpot. Claim your prize now! Limited offer!" },
];
type Result = { lead_id: string; status: string; routing_reason: string; trace: { step: string; detail: string }[];
  extracted: Record<string, unknown>; enrichment: Record<string, unknown> };

export function Intake({ api,onComplete,onSelect }: { api: string; onComplete:()=>void; onSelect:(id:string)=>void }) {
  const [text, setText] = useState("");
  const [source, setSource] = useState("email");
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(""); setResult(undefined); setBusy(true);
    try {
      if (!api) throw new Error("Set VITE_API_BASE_URL and rebuild.");
      const response = await fetch(api + "/api/ingest", { method: "POST",
        headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(90000),
        body: JSON.stringify({ raw_text: text, source }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Request failed");
      setResult(data);
      onComplete();
    } catch (err) { setError(err instanceof Error ? err.message : "Unable to submit"); }
    finally { setBusy(false); }
  }
  return <section className="intake">
    <h1>Lead intake</h1><p>Paste a synthetic inquiry or edit a sample before submitting.</p>
    <form onSubmit={submit} className="panel">
      <fieldset disabled={busy}><legend>Editable presets</legend><div className="presets">{presets.map(p =>
        <button key={p.label} type="button" onClick={() => { setText(p.text); setSource(p.source); setResult(undefined); setError(""); }}>{p.label}</button>)}</div>
        <label htmlFor="intake-source">Source</label><select id="intake-source" value={source} onChange={e => setSource(e.target.value)}>
          {["email","form","dm","transcript"].map(s => <option key={s}>{s}</option>)}</select>
        <label htmlFor="intake-text">Inquiry</label><textarea id="intake-text" required maxLength={6000} rows={5} value={text} onChange={e => setText(e.target.value)} />
        <button disabled={busy}>{busy ? "Checking inquiry…" : "Triage lead"}</button>
      </fieldset>
    </form>
    {error && <p role="alert">{error}</p>}
    {result && <article className="panel" aria-live="polite"><h2>{result.status.replaceAll("_"," ")}</h2>
      <p>{result.routing_reason}</p><p className="meta">Lead ID · {result.lead_id}</p>
      <button onClick={()=>onSelect(result.lead_id)}>Open lead</button>
      <h3>Processing trace</h3><ol>{result.trace.map((t,i) => <li key={i}><strong>{t.step}</strong> · {t.detail}</li>)}</ol>
      {[["Extraction",result.extracted],["Verification",result.enrichment]].map(([label, fields]) =>
        <details key={String(label)}><summary>{String(label)}</summary><dl>{Object.entries(fields).map(([name,value]) =>
          <div key={name}><dt>{name.replaceAll("_"," ")}</dt><dd>{Array.isArray(value) ? value.join(", ") || "None" : String(value ?? "Unspecified")}</dd></div>)}</dl></details>)}
    </article>}
  </section>;
}
