import http from "node:http";
import { Resolver } from "node:dns/promises";
import https from "node:https";
import { isIP } from "node:net";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createInflate, createBrotliDecompress } from "node:zlib";
import ipaddr from "ipaddr.js";
import { Parser } from "htmlparser2";
import type { LookupFunction } from "node:net";

type Address = { address: string; family: 4 | 6 };
export class DestinationError extends Error {}
export function pinnedLookup(addresses: Address[]): LookupFunction {
  return (_host, options, callback) => {
    const matches = addresses.filter(a => !options.family || a.family === options.family);
    if (!matches.length) return callback(new Error("No matching address"), "", 0);
    if (options.all) return callback(null, matches);
    callback(null, matches[0].address, matches[0].family);
  };
}

export function publicAddress(address: string) {
  const ip = ipaddr.process(address);
  return ip.range() === "unicast" && (ip.kind() === "ipv4" || /^[23]/.test(ip.toString()));
}

function makeResolver() {
  const resolver = new Resolver({ timeout: 1800, tries: 1 });
  if (process.env.DNS_SERVERS) resolver.setServers(process.env.DNS_SERVERS.split(",").map(s => s.trim()));
  return resolver;
}

async function addressesFor(host: string, resolver: Resolver) {
  async function resolve(family: 4 | 6): Promise<Address[]> {
    try {
      const ips = await (family === 4 ? resolver.resolve4(host) : resolver.resolve6(host));
      return ips.map(address => ({ address, family }));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENODATA") return [];
      throw err;
    }
  }
  const addresses = (await Promise.all([resolve(4), resolve(6)])).flat();
  if (!addresses.length || addresses.some(a => !publicAddress(a.address))) throw new DestinationError("Non-public or missing address");
  return addresses;
}

const limit = 65536;
async function checkDestination(url: URL, resolver: Resolver) {
  if (!["http:", "https:"].includes(url.protocol) || url.port || url.username || url.password ||
      !url.hostname.includes(".") || isIP(url.hostname) || url.hostname.includes(":")) throw new DestinationError("Disallowed destination");
  return addressesFor(url.hostname, resolver);
}

export async function validateWebhook(value: string, signal = AbortSignal.timeout(5000)) {
  let url: URL;
  try { url = new URL(value); } catch { throw new DestinationError("Invalid webhook URL"); }
  const resolver=makeResolver();
  const cancel=()=>resolver.cancel();
  signal.throwIfAborted();
  signal.addEventListener("abort",cancel,{once:true});
  try { return {url,addresses:await checkDestination(url,resolver)}; }
  finally { signal.removeEventListener("abort",cancel); }
}

export async function sendWebhook(value:string, payload:Record<string,unknown>, eventId:string, prepare=validateWebhook) {
  const signal=AbortSignal.timeout(5000);
  const {url,addresses}=await prepare(value,signal);
  const transport=url.protocol==="https:" ? https : http;
  return new Promise<number>((resolve,reject)=>{
    const req=transport.request(url,{method:"POST",agent:false,lookup:pinnedLookup(addresses),signal,
      headers:{"Content-Type":"application/json","X-LeadTriage-Event-Id":eventId}},res=>{
      resolve(res.statusCode ?? 0);
      res.destroy();
    });
    req.once("error",reject);
    req.end(JSON.stringify(payload));
  });
}
export async function pageTitle(res: http.IncomingMessage, signal: AbortSignal) {
  let wire = 0, decoded = 0, title = "", inTitle = false, headComplete = false;
  const parser = new Parser({
    onopentag(name) { if (name === "title") inTitle = true; },
    onclosetag(name) {
      if (name === "title") inTitle = false;
      if (name === "title" || name === "head") headComplete = true;
    },
    ontext(value) { if (inTitle) title += value; },
  });
  const encoding = res.headers["content-encoding"] ?? "identity";
  const decoder = new Map([["gzip", createGunzip], ["br", createBrotliDecompress], ["deflate", createInflate]]).get(encoding);
  if (encoding !== "identity" && !decoder) throw new Error("Unsupported content encoding");
  const cap = new Transform({ transform(chunk, _enc, next) {
    wire += chunk.length;
    next(wire > limit ? new Error("Title read limit") : null, chunk);
  } });
  const utf8 = new TextDecoder();
  const sink = new Writable({ write(chunk, _enc, next) {
    decoded += chunk.length;
    if (decoded > limit) return next(new Error("Title read limit"));
    parser.write(utf8.decode(chunk, { stream: true }));
    next(headComplete ? headRead : undefined);
  } });
  const headRead = new Error("HTML head read");
  try {
    if (decoder) await pipeline(res, cap, decoder(), sink, { signal });
    else await pipeline(res, cap, sink, { signal });
  } catch (err) { if (err !== headRead) throw err; }
  parser.end(utf8.decode());
  return title.replace(/\s+/g, " ").trim().slice(0, 240) || null;
}

export async function website(domain: string, deadline?: AbortSignal) {
  const signal = AbortSignal.any([AbortSignal.timeout(5000), ...(deadline ? [deadline] : [])]);
  const resolver = makeResolver();
  signal.addEventListener("abort", () => resolver.cancel(), { once: true });
  let status: number | null = null;
  let live = false;
  try {
    let url = new URL("https://" + domain);
    for (let hop = 0; hop <= 3; hop++) {
      signal.throwIfAborted();
      const addresses = await checkDestination(url, resolver);
      const transport = url.protocol === "https:" ? https : http;
      const res = await new Promise<http.IncomingMessage>((resolve, reject) =>
        transport.get(url, { lookup: pinnedLookup(addresses), agent: false, signal,
          headers: { "User-Agent": "LeadTriage/1.0", Accept: "text/html", "Accept-Encoding": "identity" }
        }, resolve).once("error", reject));
      try {
        status = res.statusCode ?? null;
        if ([301, 302, 303, 307, 308].includes(status ?? 0) && res.headers.location) {
          url = new URL(res.headers.location, url);
          continue;
        }
        live = status !== null && status >= 200 && status < 300;
        if (!live) throw new Error("HTTP " + status);
        const title = res.headers["content-type"]?.includes("text/html") ? await pageTitle(res, signal) : null;
        return { live, status, title, error: null };
      } finally { res.destroy(); }
    }
    throw new Error("Redirect limit");
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code || (err as Error).message;
    return { live, status, title: null, error: String(reason).slice(0, 100) };
  }
}

export async function mx(domain: string, deadline?: AbortSignal) {
  const resolver = makeResolver();
  const cancel = () => resolver.cancel();
  const timer = setTimeout(cancel, 3000);
  deadline?.addEventListener("abort",cancel,{once:true});
  try {
    deadline?.throwIfAborted();
    const records = (await resolver.resolveMx(domain)).map(answer => answer.exchange);
    const positive = records.some(exchange => exchange && exchange !== ".");
    return { valid: positive, undeliverable: records.length > 0 && !positive,
      evidence: positive ? records.slice(0, 4).join(", ") : "No qualifying MX", error: null };
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code ?? "DNS error";
    return { valid: false, undeliverable: reason === "ENOTFOUND", evidence: reason, error: reason };
  } finally { clearTimeout(timer); deadline?.removeEventListener("abort",cancel); }
}
