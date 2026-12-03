import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { Resolver } from "node:dns/promises";
import https from "node:https";
import { EventEmitter } from "node:events";
import { validateWebhook, website } from "../../dist/network.js";
import { pageTitle, pinnedLookup, publicAddress } from "../../dist/network.js";
import { triage } from "../../dist/triage.js";

const text = "Pricing for 10 people? Rahul@Acme.IO";
function fixtures(fields = {}, content = "POTENTIAL_INQUIRY") {
  return {
    extract: async () => ({ model: "fixture", tokens: 10, latency_ms: 1, inquiry_content: content,
      lead: { contact_name: null, email: "rahul@acme.io", company_name: null, company_domain: null,
        budget: null, summary: "Pricing request", intent: "SALES", confidence_score: .75, urgency: "LOW", missing_fields: [], ...fields } }),
    mx: async () => ({ valid: true, undeliverable: false, evidence: "fixture MX", error: null }),
    website: async () => ({ live: false, status: 403, title: null, error: "HTTP 403" }),
  };
}

test("verified MX qualifies at 0.75 despite website 403, preserving source email casing", async () => {
  const result = await triage(text, fixtures());
  assert.equal(result.status, "AUTO_QUALIFIED");
  assert.equal(result.enrichment.website_status_code, 403);
  assert.equal(result.extracted.email, "Rahul@acme.io");
});

test("routing precedence and source grounding", async () => {
  for (const [raw, fields, status] of [
    [text, { confidence_score: .74 }, "NEEDS_REVIEW"],
    [text, { intent: "SUPPORT" }, "NEEDS_REVIEW"],
    ["Pricing?", {}, "NEEDS_REVIEW"],
    ["Pricing? Me@gmail.com", { email: "me@gmail.com" }, "NEEDS_REVIEW"],
    ["Casino jackpot!", { intent: "SPAM" }, "REJECTED"],
  ]) assert.equal((await triage(raw, fixtures(fields))).status, status);
  const services = fixtures({ company_domain: "acme.io" });
  services.website = async () => ({ live: true, status: 200, title: "Acme", error: null });
  assert.equal((await triage("Pricing for acme.io? Call me at +1 202 555 0123", services)).status, "AUTO_QUALIFIED");
  const invented = await triage("Pricing for 10 seats?", fixtures({ budget: "$10" }));
  assert.equal(invented.extracted.email, null);
  assert.equal(invented.extracted.budget, null);
});

test("unknown intent distinguishes gibberish and unrelated messages from incomplete inquiries", async () => {
  for (const [raw, content, status] of [
    ["zxqv plmkj qqqq zzzx", "GIBBERISH", "REJECTED"],
    ["My favorite color is green.", "UNRELATED", "REJECTED"],
    ["Can we talk?", "POTENTIAL_INQUIRY", "NEEDS_REVIEW"],
  ]) {
    const result = await triage(raw, fixtures({ intent: "UNKNOWN", confidence_score: 0 }, content));
    assert.equal(result.status, status);
    assert.ok(result.trace.at(-1).detail.includes(result.routing_reason));
    assert.equal("inquiry_content" in result.extracted, false);
  }
});

test("model failure is bounded and routes to review even with positive MX", async () => {
  const services = fixtures();
  let count = 0;
  services.extract = async () => { count++; throw new Error("bad response"); };
  const result = await triage(text, services);
  assert.equal(count, 2);
  assert.equal(result.extracted.confidence_score, 0);
  assert.equal(result.status, "NEEDS_REVIEW");
});

test("budget uses the source spelling and excludes quantities of seats and people", async () => {
  for (const [raw, proposed, expected] of [
    ["Quote for 12 seats?", "12", null],
    ["Can I get pricing for a team of 12?", "12", null],
    ["Quote for 12–18 people?", "12–18 people", null],
    ["12 seats. Our budget is 12.", "12", "12"],
    ["Our budget is INR 3–5 lakh per quarter.", "inr 3–5 lakh per quarter", "INR 3–5 lakh per quarter"],
    ["12 users at $8k/month", "$8k/month", "$8k/month"],
  ]) {
    const result=await triage(raw,fixtures({budget:proposed}));
    assert.equal(result.extracted.budget,expected);
    assert.equal(result.extracted.missing_fields.includes("budget"),expected===null);
  }
});

test("independent verification failures send a business inquiry to review", async()=>{
  const services=fixtures();
  services.mx=async()=>{throw new Error("fixture DNS timeout");};
  const result=await triage(text,services);
  assert.equal(result.status,"NEEDS_REVIEW");
  assert.equal(result.enrichment.domain_valid,false);
  assert.equal(result.enrichment.website_status_code,403);
  assert.equal(result.enrichment.enrichment_errors.length,2);
});

test("destination checks reject a mixed DNS answer and stop at an unsafe redirect", async t=>{
  t.mock.method(Resolver.prototype,"resolve4",async()=>["8.8.8.8"]);
  const v6=t.mock.method(Resolver.prototype,"resolve6",async()=>["::1"]);
  await assert.rejects(validateWebhook("https://fixture.example"),/Non-public/);
  v6.mock.mockImplementation(async()=>[]);
  const requests=t.mock.method(https,"get",(_url,_options,receive)=>{
    const res=Readable.from([]);
    res.statusCode=302;
    res.headers={location:"https://127.0.0.1/"};
    queueMicrotask(()=>receive(res));
    return new EventEmitter();
  });
  const result=await website("fixture.example");
  assert.equal(requests.mock.callCount(),1);
  assert.equal(result.live,false);
  assert.match(result.error,/Disallowed destination/);
});

test("address checks and both pinned lookup callback shapes", () => {
  for (const address of ["::1","::ffff:127.0.0.1","169.254.169.254","192.168.0.1","2001:db8::1"])
    assert.equal(publicAddress(address), false);
  assert.equal(publicAddress("8.8.8.8"), true);
  const addresses = [{ address: "8.8.8.8", family: 4 }];
  const lookup = pinnedLookup(addresses);
  lookup("", { all: true }, (err, values) => { assert.ifError(err); assert.deepEqual(values, addresses); });
  lookup("", {}, (err, ip, family) => { assert.ifError(err); assert.equal(ip,"8.8.8.8"); assert.equal(family,4); });
  lookup("", { family: 6 }, err => assert.ok(err));
});

test("compressed HTML title decodes entities and obeys the decoded byte cap", async () => {
  function html(source) {
    const stream = Readable.from([gzipSync(source)]);
    stream.headers = { "content-encoding": "gzip" };
    return stream;
  }
  assert.equal(await pageTitle(html("<title>A &amp; B</title>"), AbortSignal.timeout(1000)), "A & B");
  await assert.rejects(pageTitle(html("X".repeat(70000)), AbortSignal.timeout(1000)), /limit/);
});
