import { kindOf, mimeOf } from "./attachments.ts";

export type BinaryPreview = "image" | "audio" | "video" | "pdf" | "docx" | "pptx" | "xlsx" | "zip";
export type TextPreview = "csv" | "tsv" | "json" | "jsonl" | "svg" | "mermaid" | "notebook" | "html";

function extension(path: string) {
  return /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase();
}

export function binaryPreview(path: string): BinaryPreview | undefined {
  const ext = extension(path);
  if (ext === "docx" || ext === "xlsx" || ext === "pptx" || ext === "zip") return ext;
  if (ext === "svg") return; // also offer source and line navigation
  const kind = ext && kindOf(mimeOf(path, ""));
  if (kind === "image" || kind === "audio" || kind === "video" || kind === "pdf") return kind;
}

export function textPreview(path: string): TextPreview | undefined {
  const ext = extension(path);
  if (ext === "csv" || ext === "tsv" || ext === "json" || ext === "svg") return ext;
  if (ext === "jsonl" || ext === "ndjson") return "jsonl";
  if (ext === "mermaid" || ext === "mmd") return "mermaid";
  if (ext === "ipynb") return "notebook";
  if (ext === "html" || ext === "htm") return "html";
}

export const MAX_ROWS = 5000;
export const MAX_COLUMNS = 128;
export const MAX_CELLS = 50000;
export type Sheet = { name: string; rows: string[][]; limited?: boolean };

// Do not evaluate spreadsheet formulas. Preserve leading zeroes, embedded
// newlines, empty trailing columns and double-quoted delimiters.
export function delimited(text: string, delimiter: "," | "\t"): Sheet {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = "";
  let quoted = false;
  let cells = 0;
  let limited = false;
  const input = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  for (let i = 0; i <= input.length; i++) {
    const c = input[i];
    if (quoted) {
      if (c === undefined) throw Error("引号未闭合，请切换到源码查看");
      if (c !== '"') value += c;
      else if (input[i + 1] === '"') { value += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && !value) {
      quoted = true;
    } else if (c === delimiter || c === "\n" || c === undefined) {
      if (c === undefined && (i === 0 || input[i - 1] === "\n")) break;
      if (row.length < MAX_COLUMNS) row.push(value);
      else limited = true;
      value = "";
      if (c !== delimiter) {
        cells += row.length;
        if (rows.length >= MAX_ROWS || cells > MAX_CELLS) { limited = true; break; }
        rows.push(row);
        row = [];
      }
    } else value += c;
  }
  return { name: delimiter === "," ? "CSV" : "TSV", rows, limited };
}

export function columnName(index: number): string {
  let label = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26))
    label = String.fromCharCode(65 + (n - 1) % 26) + label;
  return label;
}

export function parseJsonText(text: string, lines: boolean): unknown {
  const input = text.replace(/^\uFEFF/, "");
  if (!lines) return JSON.parse(input);
  return input.split(/\r?\n/).flatMap((line, i) => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line)]; }
    catch { throw Error("第 " + (i + 1) + " 行不是有效的 JSON"); }
  });
}
