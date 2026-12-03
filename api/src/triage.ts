import { setTimeout as delay } from "node:timers/promises";
import { businessFields, extract, type Lead } from "./extract.js";
import { mx, website } from "./network.js";
import { Deferred, Exhausted } from "./quota.js";

const free = new Set(["gmail.com","googlemail.com","outlook.com","hotmail.com","live.com","yahoo.com","yahoo.co.in","icloud.com","aol.com","proton.me","protonmail.com"]);
const emailPattern = /\b[A-Z0-9._%+-]+@(?:[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?\.)+[A-Z]{2,63}\b/gi;
const domainPattern = /\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}\b/gi;
type Event = { step: string; detail: string };

function groundedBudget(text: string, proposed: string | null) {
  const value = proposed?.trim();
  if (!value) return null;
  // Remove explicit quantities before matching so "12 seats" cannot support a budget of 12.
  const financialText = text.replace(/\b\d[\d,.]*(?:\s*[-–]\s*\d[\d,.]*)?\s*[- ]?\s*(?:seats?|users?|people|employees?|licenses?|licences?)\b/gi, "\0");
  if (/^\d+(?:[.,]\d+)*$/.test(value)) {
    // A bare number needs financial context, including when the same number appears twice.
    for (const amount of financialText.matchAll(/\b\d+(?:[.,]\d+)*\b/g)) {
      if (amount[0] !== value) continue;
      const before = financialText.slice(0, amount.index);
      const after = financialText.slice(amount.index + value.length);
      if (/(?:\b(?:budget|spend|cost|pay|price)(?:\s+(?:is|of|up to|around))?\s*[:=]?|[$€£₹]|\b(?:usd|eur|gbp|inr))\s*$/i.test(before) ||
          /^\s*(?:usd|eur|gbp|inr|dollars?|rupees?)\b/i.test(after)) return value;
    }
    return null;
  }
  const start = financialText.toLowerCase().indexOf(value.toLowerCase());
  return start < 0 ? null : financialText.slice(start, start + value.length);
}

export async function enrich(lead: Lead, trace: Event[], services = { mx, website }) {
  const sender = lead.email?.split("@")[1]?.toLowerCase();
  const personal = !!sender && free.has(sender);
  const site = lead.company_domain ?? (personal ? undefined : sender);
  const [mail, web] = await Promise.all([
    sender ? services.mx(sender).catch(()=>({valid:false,undeliverable:false,evidence:"Lookup unavailable",error:"Lookup unavailable"})) : null,
    site ? services.website(site).catch(()=>({live:false,status:null,title:null,error:"Lookup unavailable"})) : null,
  ]);
  trace.push({ step: "Email MX", detail: mail ? sender + " · " + mail.evidence : "Skipped · no evidenced email" },
    { step: "Website", detail: web ? site + (lead.company_domain ? "" : " (from email)") + " · " + (web.status ?? "unknown") + " " + (web.error ?? web.title ?? "") : "Skipped · no business domain" });
  const enrichment = { domain_valid: mail?.valid ?? false, is_free_email: personal, website_live: web?.live ?? false,
    website_status_code: web?.status ?? null, website_title: web?.title ?? null,
    enrichment_errors: [mail?.error && "MX: " + mail.error, web?.error && "Website: " + web.error].filter(Boolean) };
  return { enrichment, mail, web };
}

export async function triage(text: string, services = { extract, mx, website }) {
  const trace: Event[] = [];
  let lead: Lead = { contact_name: null, email: null, company_name: null, company_domain: null, budget: null,
    intent: "UNKNOWN", urgency: "LOW", confidence_score: 0, missing_fields: [], summary: "Extraction unavailable." };
  let fallback = true;
  let content: Awaited<ReturnType<typeof extract>>["inquiry_content"] = "POTENTIAL_INQUIRY";
  let maxTokens = 1024;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const result = await services.extract(text, maxTokens);
      lead = result.lead;
      content = result.inquiry_content;
      trace.push({ step: "Extraction", detail: [result.model, result.tokens + " tokens", result.latency_ms + " ms"].join(" · ") });
      fallback = false;
      break;
    } catch (err) {
      if (err instanceof Deferred) throw err;
      if (err instanceof Exhausted) {
        trace.push({step:"Extraction",detail:err.message});
        break;
      }
      const message = (err as Error).message;
      const reason = /^Groq HTTP \d{3}$|^Incomplete extraction$|^Missing Groq key$/.test(message) ? message : "Invalid response or provider unavailable";
      trace.push({ step: "Extraction", detail: "Attempt " + attempt + " · " + reason });
      if (attempt === 2 || /Missing Groq key|HTTP 4\d\d/.test(reason)) break;
      if (reason === "Incomplete extraction") maxTokens = 1536;
      await delay(200);
    }
  }
  const emails = [...new Set(text.match(emailPattern) ?? [])];
  const target = lead.email;
  const candidates = target ? emails.filter(e => e.toLowerCase() === target.toLowerCase()) : emails;
  const match = candidates.find(e => e === target) ?? (candidates.length === 1 ? candidates[0] : undefined);
  lead.email = null;
  let sender: string | undefined;
  if (match) {
    const [local, host] = match.split("@");
    sender = host.toLowerCase();
    lead.email = local + "@" + sender;
  }
  const personal = !!sender && free.has(sender);
  const domains: string[] = text.toLowerCase().match(domainPattern) ?? [];
  const proposed = lead.company_domain?.toLowerCase();
  lead.company_domain = proposed && domains.includes(proposed) && !free.has(proposed) ? proposed : null;
  lead.budget = groundedBudget(text, lead.budget);
  for (const field of ["contact_name","company_name"] as const) {
    const value = lead[field];
    if (value && !text.toLowerCase().includes(value.toLowerCase())) lead[field] = null;
  }
  lead.missing_fields = businessFields.filter(field => !lead[field]);
  const { enrichment, mail, web } = await enrich(lead,trace,services);
  const phone = text.match(/(?:call(?:\s+me)?(?:\s+at)?|phone|callback|reach me at)\s*[:+()]?\s*([\d()+ .-]{7,25})/i)?.[1];
  const callback = !!phone && /^\d{7,15}$/.test(phone.replace(/\D/g, ""));
  let status = "NEEDS_REVIEW";
  let reason = "Missing qualifying intent, contact, confidence or verification.";
  if (fallback) reason = "Model extraction unavailable. See extraction trace.";
  else if (lead.intent === "SPAM") { status = "REJECTED"; reason = "The inquiry was classified as spam."; }
  else if (content === "GIBBERISH" || content === "UNRELATED") {
    status = "REJECTED";
    reason = content === "GIBBERISH" ? "No intelligible inquiry in the submitted text." : "The submitted text is unrelated to a business or support inquiry.";
  }
  else if (lead.intent === "SUPPORT") reason = "Support inquiry requires review.";
  else if (personal) reason = "Personal email requires review.";
  else if (!lead.email && !callback) reason = "No evidenced contact method.";
  else if (lead.confidence_score < 0.75) reason = "Extraction confidence below 0.75.";
  else if (["SALES", "PARTNERSHIP"].includes(lead.intent) && (callback || (lead.email && !mail?.undeliverable)) && (mail?.valid || web?.live)) {
    status = "AUTO_QUALIFIED";
    reason = mail?.valid ? "Business inquiry with verified sender MX." : "Business inquiry with a verified live website.";
  }
  trace.push({ step: "Routing", detail: status + " · " + reason });
  return { status, extracted: lead, enrichment, routing_reason: reason, trace };
}
