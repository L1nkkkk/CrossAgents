import { BlobReader, ZipReader, type FileEntry } from "@zip.js/zip.js";
import { bytes } from "./attachments";
import { MAX_CELLS, MAX_COLUMNS, MAX_ROWS, type Sheet } from "./filePreview";

export type ArchivePreview =
  | { kind: "table"; sheets: Sheet[] }
  | { kind: "docx" | "pptx"; pages: string[][] };

type ReadXml = (name: string) => Promise<Document>;
const elements = (root: Document | Element, tag: string) => Array.from(root.getElementsByTagNameNS("*", tag));
const runs = (node: Element) => elements(node, "t").map(t => t.textContent).join("");
function paragraphs(doc: Document) {
  const blocks = elements(doc, "p");
  if (blocks.length > 5000) throw Error("段落过多，请用默认程序打开");
  return blocks.map(runs).filter(Boolean);
}
const relationId = (node: Element) => Array.from(node.attributes).find(a => a.localName === "id" && a.prefix)?.value;

// Only consume parts from this archive. Never open external relationships.
async function orderedParts(read: ReadXml, spreadsheet: boolean) {
  const file = spreadsheet ? "workbook.xml" : "presentation.xml";
  const dir = spreadsheet ? "xl/" : "ppt/";
  const doc = await read(dir + file);
  const rels = await read(dir + "_rels/" + file + ".rels");
  const targets = new Map<string, string>();
  for (const rel of elements(rels, "Relationship")) {
    const target = rel.getAttribute("Target") ?? "";
    const path = target.startsWith("/") ? target.slice(1) : dir + target.replace(/^\.\//, "");
    const allowed = spreadsheet ? /^xl\/worksheets\/[^/]+\.xml$/ : /^ppt\/slides\/[^/]+\.xml$/;
    if (allowed.test(path) && rel.getAttribute("TargetMode") !== "External")
      targets.set(rel.getAttribute("Id") ?? "", path);
  }
  const parts = elements(doc, spreadsheet ? "sheet" : "sldId").flatMap(node => {
    const path = targets.get(relationId(node) ?? "");
    return path ? [{ path, name: node.getAttribute("name") ?? path }] : [];
  });
  if (!parts.length) throw Error("没有找到可读取的工作表或幻灯片");
  if (parts.length > (spreadsheet ? 64 : 300)) throw Error("工作表或幻灯片过多，请用默认程序打开");
  return parts;
}

function worksheet(doc: Document, name: string, shared: string[], budget: { cells: number; chars: number }): Sheet {
  const rows: string[][] = [];
  let limited = false;
  outer: for (const row of elements(doc, "row")) {
    const index = row.hasAttribute("r") ? Number(row.getAttribute("r")) - 1 : rows.length;
    if (!Number.isInteger(index) || index < rows.length || index >= MAX_ROWS) { limited = true; continue; }
    while (rows.length <= index) rows.push([]);
    const values = rows[index];
    for (const cell of elements(row, "c")) {
      const ref = /^([A-Z]+)\d+$/i.exec(cell.getAttribute("r") ?? "");
      const col = ref ? Array.from(ref[1].toUpperCase()).reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1 : values.length;
      if (col >= MAX_COLUMNS) { limited = true; continue; }
      const type = cell.getAttribute("t");
      const raw = elements(cell, "v")[0]?.textContent;
      const formula = elements(cell, "f")[0]?.textContent;
      const value = type === "inlineStr" ? runs(cell)
        : raw == null || raw === "" ? (formula ? "=" + formula : "")
        : type === "s" ? shared[Number(raw)] ?? ""
        : type === "b" ? (raw === "1" ? "TRUE" : "FALSE") : raw;
      budget.chars -= value.length;
      if (--budget.cells < 0 || budget.chars < 0) { limited = true; break outer; }
      values[col] = value;
    }
  }
  return { name, rows, limited };
}

export async function readArchive(blob: Blob, kind: "zip" | "docx" | "xlsx" | "pptx", signal: AbortSignal): Promise<ArchivePreview> {
  const reader = new ZipReader(new BlobReader(blob), { useWebWorkers: false });
  const files = new Map<string, FileEntry>();
  let remaining = 12 * 1024 * 1024;
  let elementsLeft = 200000;
  const read: ReadXml = async name => {
    signal.throwIfAborted();
    const entry = files.get(name);
    if (!entry || entry.encrypted) throw Error("文档已加密或缺少 " + name);
    const limit = "文档解压后的内容过大，请用默认程序打开";
    if (entry.uncompressedSize > remaining) throw Error(limit);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let xml = "";
    await entry.getData(new WritableStream<Uint8Array>({
      write(chunk) {
        remaining -= chunk.byteLength;
        if (remaining < 0) throw Error(limit);
        xml += decoder.decode(chunk, { stream: true });
      },
    }), { signal, checkSignature: true });
    xml += decoder.decode();
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw Error("文档包含不支持的 XML 声明");
    for (const _ of xml.matchAll(/<[A-Za-z_]/g)) {
      if (--elementsLeft < 0) throw Error(limit);
    }
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.querySelector("parsererror")) throw Error("无法解析 " + name);
    return doc;
  };
  try {
    let count = 0;
    const rows = [["文件名", "原始大小", "压缩后"]];
    for await (const entry of reader.getEntriesGenerator()) {
      signal.throwIfAborted();
      if (++count > 5000) throw Error("压缩包超过 5,000 个条目，请用默认程序打开");
      if (entry.directory) continue;
      if (kind === "zip") rows.push([entry.filename, bytes(entry.uncompressedSize), bytes(entry.compressedSize)]);
      else files.set(entry.filename, entry);
    }
    if (kind === "zip") return { kind: "table", sheets: [{ name: "ZIP 目录", rows }] };
    if (kind === "docx") return { kind, pages: [paragraphs(await read("word/document.xml"))] };
    const parts = await orderedParts(read, kind === "xlsx");
    if (kind === "pptx") {
      const pages: string[][] = [];
      for (const part of parts) pages.push(paragraphs(await read(part.path)));
      return { kind, pages };
    }
    const shared = files.has("xl/sharedStrings.xml") ? elements(await read("xl/sharedStrings.xml"), "si").map(runs) : [];
    const budget = { cells: MAX_CELLS, chars: 4 * 1024 * 1024 };
    const sheets: Sheet[] = [];
    for (const part of parts) sheets.push(worksheet(await read(part.path), part.name, shared, budget));
    return { kind: "table", sheets };
  } finally {
    await reader.close();
  }
}
