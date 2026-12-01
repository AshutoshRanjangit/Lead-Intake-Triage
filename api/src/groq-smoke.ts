import { businessFields, extract } from "./extract.js";
import { sample } from "./db.js";

const { lead, ...metrics } = await extract(sample.raw_text);
if (lead.email !== "mira@fieldwork.example" || lead.budget !== null || lead.intent !== "SALES") {
  throw new Error("Extraction did not match the synthetic inquiry");
}
lead.missing_fields = businessFields.filter(field => lead[field] === null);
console.log(JSON.stringify({ ...metrics, extracted: lead }, null, 2));
