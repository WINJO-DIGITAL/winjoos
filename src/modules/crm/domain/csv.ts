/**
 * RFC 4180 CSV, written here rather than pulled in: quoted fields, doubled quotes, CRLF or LF, a UTF-8 BOM, and
 * either comma or semicolon separators (Excel in some locales). Formula-like cells are neutralised on export.
 */
export type CsvTable = { headers: string[]; rows: string[][] };

export class CsvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CsvError";
  }
}

export function parseCsv(text: string, maxRows = 50_000): CsvTable {
  const src = text.replace(/^﻿/, "");
  const firstLine = src.slice(0, src.search(/\r?\n|$/));
  const sep = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ";" : ",";
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let inQuotes = false;
  let i = 0;
  const pushRecord = () => {
    record.push(field);
    field = "";
    if (!(record.length === 1 && record[0] === "")) records.push(record);
    record = [];
    if (records.length > maxRows + 1) throw new CsvError(`The file has more than ${maxRows.toLocaleString("en-GB")} rows.`);
  };
  while (i < src.length) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"' && field === "") { inQuotes = true; i++; continue; }
    if (c === sep) { record.push(field); field = ""; i++; continue; }
    if (c === "\r" && src[i + 1] === "\n") { pushRecord(); i += 2; continue; }
    if (c === "\n" || c === "\r") { pushRecord(); i++; continue; }
    field += c; i++;
  }
  if (inQuotes) throw new CsvError("A quoted value is never closed.");
  if (field !== "" || record.length) pushRecord();
  if (records.length === 0) throw new CsvError("The file is empty.");
  const headers = records[0].map((h) => h.trim());
  if (headers.every((h) => h === "")) throw new CsvError("The first row must hold column names.");
  const seen = new Set<string>();
  for (const h of headers) {
    const key = h.toLowerCase();
    if (h && seen.has(key)) throw new CsvError(`Two columns are both called "${h}".`);
    seen.add(key);
  }
  const rows = records.slice(1).map((r) => {
    const out = r.map((v) => v.trim());
    while (out.length < headers.length) out.push("");
    return out.slice(0, headers.length);
  });
  return { headers, rows };
}

function cell(value: unknown): string {
  if (value == null) return "";
  let s = value instanceof Date ? value.toISOString() : String(value);
  // A cell starting with = + - @ (or a tab/CR) runs as a formula in spreadsheet apps: prefix it so it stays text.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(headers: string[], rows: unknown[][]): string {
  return "﻿" + [headers, ...rows].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}
