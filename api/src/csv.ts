import { parse, CsvError } from "csv-parse/sync";
import { input } from "./queue.js";

export class UploadError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}
type Row = { record: number; lead?: ReturnType<typeof input.parse>; error?: string };
export function readCsv(buffer: Buffer) {
  const rows: Row[] = [];
  let header: string[] | undefined;
  let consumed = 0;
  try {
    parse(buffer, { bom: true, skip_empty_lines: true, relax_column_count: true, max_record_size: 32768,
      on_record(fields: string[], info) {
        consumed = info.bytes;
        if (!header) {
          header = fields.map(s => s.trim());
          if (new Set(header).size !== header.length || !header.includes("source") || !header.includes("raw_text") ||
            header.some(s => !["source","raw_text","external_id"].includes(s))) throw new UploadError("Expected source, raw_text and optional external_id headers");
          return null;
        }
        if (rows.length >= 100) throw new UploadError("Maximum 100 data records",413);
        const record = rows.length + 2;
        if (fields.length !== header.length) rows.push({ record, error: "Wrong number of fields" });
        else {
          const parsed = input.safeParse(Object.fromEntries(header.map((key,i) => [key,fields[i]])));
          rows.push(parsed.success ? { record, lead: parsed.data } : { record, error: "Invalid " + String(parsed.error.issues[0].path[0]) });
        }
        return null;
      } });
  } catch (error) {
    if (!(error instanceof CsvError)) throw error;
    if (!header) throw new UploadError("Malformed CSV header");
    if (rows.length >= 100) throw new UploadError("Maximum 100 data records",413);
    const lineCount = (s: string) => s.split(/\r\n|\r|\n/).length;
    const start = lineCount(buffer.subarray(0,consumed).toString());
    const end = lineCount(buffer.toString().replace(/(?:\r\n|\r|\n)$/, ""));
    rows.push({ record: rows.length + 2, error: "Ambiguous CSV tail, lines " + start + "–" + end + ". Correct and re-upload. " + error.code });
  }
  if (!header || !rows.length) throw new UploadError("CSV must include a header and data");
  return rows;
}
