import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import type { MediaContent } from "@bindings/MediaContent";
import { api, errorText, scopeKey, type FileScope } from "./api";
import { bytes, mimeOf } from "./lib/attachments";
import { binaryPreview, columnName, delimited, parseJsonText, type Sheet, type TextPreview } from "./lib/filePreview";
import { decodeBase64 } from "./lib/mediaLoader";
import type { ArchivePreview } from "./lib/officePreview";
import { Prose } from "./components";
import { MermaidBlock } from "./mermaid";

const HtmlPreview = lazy(() => import("./HtmlPreview"));
export const PREVIEW_CHUNK = 1024 * 1024;
const PAGE = 100;

function Table({ sheets }: { sheets: Sheet[] }) {
  const [index, select] = useState(0);
  const [query, filter] = useState("");
  const [page, go] = useState(0);
  const sheet = sheets[index];
  const columns = useMemo(() => Array.from({ length: sheet.rows.reduce((n, row) => Math.max(n, row.length), 0) }, (_, i) => columnName(i)), [sheet]);
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sheet.rows.flatMap((row, i) => !q || row.some(s => s.toLowerCase().includes(q)) ? [i] : []);
  }, [sheet, query]);
  const pages = Math.max(1, Math.ceil(matches.length / PAGE));
  return <>
    <div className="pv-bar">
      {sheets.length > 1 ? <select aria-label="工作表" value={index} onChange={e => { select(Number(e.target.value)); go(0); filter(""); }}>
        {sheets.map((s, i) => <option value={i} key={i}>{s.name}</option>)}
      </select> : <strong>{sheet.name}</strong>}
      <span>{matches.length} 行 · {columns.length} 列</span>
      <input aria-label="筛选行" placeholder="筛选行…" value={query} onChange={e => { filter(e.target.value); go(0); }} />
      {pages > 1 && <>
        <button className="ghost small" disabled={!page} onClick={() => go(page - 1)}>上一页</button>
        {page + 1} / {pages}
        <button className="ghost small" disabled={page + 1 >= pages} onClick={() => go(page + 1)}>下一页</button>
      </>}
    </div>
    {sheet.limited && <div className="fv-banner">已达到预览上限，仅显示和筛选部分数据。</div>}
    <div className="pv-scroll" key={index + "-" + page}>
      {matches.length ? <table className="pv-grid">
        <thead><tr><th />{columns.map(c => <th key={c}>{c}</th>)}</tr></thead>
        <tbody>{matches.slice(page * PAGE, (page + 1) * PAGE).map(i =>
          <tr key={i}><th scope="row">{i + 1}</th>{columns.map((c, j) => <td key={c}>{sheet.rows[i][j]}</td>)}</tr>
        )}</tbody>
      </table> : <div className="fv-empty">{query ? "没有匹配的行" : "空表"}</div>}
    </div>
  </>;
}

function JsonNode({ name, value, depth = 0 }: { name?: string; value: unknown; depth?: number }) {
  const [open, expand] = useState(depth === 0);
  const [limit, more] = useState(PAGE);
  const label = name !== undefined && <b>{JSON.stringify(name)}: </b>;
  if (value === null || typeof value !== "object") return <div>{label}{JSON.stringify(value)}</div>;
  const keys = Object.keys(value);
  const array = Array.isArray(value);
  return <details open={open} onToggle={e => expand(e.currentTarget.open)}>
    <summary>{label}{array ? "[" + keys.length + "]" : "{ " + keys.length + " }"}</summary>
    {open && <section>
      {keys.slice(0, limit).map(k => <JsonNode key={k} name={k} depth={depth + 1} value={(value as Record<string, unknown>)[k]} />)}
      {keys.length > limit && <button className="ghost small" onClick={() => more(limit + PAGE)}>再显示 {Math.min(keys.length - limit, PAGE)} 项</button>}
    </section>}
  </details>;
}

function asText(value: unknown) {
  return typeof value === "string" ? value : Array.isArray(value) ? value.filter(s => typeof s === "string").join("") : "";
}

// Notebook cells are read-only. Ignore widgets, executable HTML and binary outputs.
function notebook(value: unknown) {
  if (!value || typeof value !== "object" || !("cells" in value) || !Array.isArray(value.cells))
    throw Error("未找到 Notebook 单元格");
  const cells = value.cells.slice(0, 200).map((cell, i) => {
    const source = asText(cell?.source);
    const outputs = Array.isArray(cell?.outputs) ? cell.outputs.map((out: { text?: unknown; data?: Record<string, unknown>; traceback?: unknown }) =>
      asText(out?.text) || asText(out?.data?.["text/plain"]) || asText(out?.traceback) || "（省略非文本输出）"
    ).join("\n") : "";
    return <section key={i}>
      {cell?.cell_type === "markdown" ? <Prose text={source} doc /> : <pre>{source}</pre>}
      {outputs && <pre className="pv-output">{outputs}</pre>}
    </section>;
  });
  return <div className="pv-scroll pv-document">
    <small>Notebook · {value.cells.length} 个单元格 · 仅读取文本{value.cells.length > 200 && " · 前 200 个"}</small>{cells}
  </div>;
}

export function TextFilePreview({ format, text }: { format: TextPreview; text: string }) {
  return useMemo(() => {
    try {
      switch (format) {
        case "csv": case "tsv": return <Table sheets={[delimited(text, format === "csv" ? "," : "\t")]} />;
        case "json": case "jsonl": return <div className="pv-scroll pv-json"><JsonNode value={parseJsonText(text, format === "jsonl")} /></div>;
        case "notebook": return notebook(parseJsonText(text, false));
        case "mermaid": return <div className="pv-scroll"><MermaidBlock text={text} /></div>;
        case "html": return <Suspense fallback={null}><HtmlPreview text={text} /></Suspense>;
        case "svg": return <Media blob={new Blob([text], { type: "image/svg+xml" })} kind="image" />;
      }
    } catch (e) {
      return <div className="fv-empty err">无法预览，请切换到源码查看。{errorText(e)}</div>;
    }
  }, [format, text]);
}

function Media({ blob, kind }: { blob: Blob; kind: "image" | "audio" | "video" | "pdf" }) {
  const [url, setUrl] = useState("");
  const [error, fail] = useState(false);
  const [actual, zoom] = useState(false);
  const [size, dimensions] = useState("");
  useEffect(() => {
    const src = URL.createObjectURL(blob);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [blob]);
  if (!url) return null;
  if (error) return <div className="fv-empty err">无法解码文件，请检查格式或用默认程序打开。</div>;
  if (kind === "pdf") return <iframe className="pv-pdf" title="PDF 预览" src={url} />;
  if (kind !== "image") return <div className="pv-player">
    {kind === "audio" ? <audio controls src={url} onError={() => fail(true)} /> : <video controls src={url} onError={() => fail(true)} />}
  </div>;
  return <>
    <div className="pv-bar">{size}<button className="ghost small" onClick={() => zoom(!actual)}>{actual ? "适应窗口" : "原始尺寸"}</button></div>
    <div className="pv-scroll pv-image">
      <img className={actual ? "actual" : ""} src={url} alt="图片预览" onError={() => fail(true)}
        onLoad={({ currentTarget: el }) => dimensions(el.naturalWidth + " × " + el.naturalHeight)}
        onClick={() => zoom(!actual)} />
    </div>
  </>;
}

function DocumentPreview({ doc }: { doc: ArchivePreview }) {
  if (doc.kind === "table") return <Table sheets={doc.sheets} />;
  return <div className="pv-scroll pv-document">
    <small>{doc.kind === "docx" ? "Word · 正文预览" : "PowerPoint · 幻灯片文字"}</small>
    {doc.pages.map((page, i) => <section key={i}>
      {doc.kind === "pptx" && <strong>第 {i + 1} 页</strong>}
      {page.length ? page.map((s, j) => <p key={j}>{s}</p>) : <p>没有可预览的文字</p>}
    </section>)}
  </div>;
}

async function readBlob(scope: FileScope, path: string, first: MediaContent, signal: AbortSignal, progress: (n: number) => void) {
  const parts: BlobPart[] = [];
  let offset = 0;
  let chunk = first;
  for (;;) {
    signal.throwIfAborted();
    if (chunk.path !== first.path || chunk.size !== first.size || chunk.offset !== offset || chunk.mime !== first.mime)
      throw Error("文件已变化，请重新读取");
    const data = decodeBase64(chunk.data);
    offset += data.byteLength;
    if (!data.byteLength || offset > first.size || chunk.eof !== (offset === first.size))
      throw Error("文件为空或读取不完整");
    parts.push(data);
    progress(offset);
    if (chunk.eof) break;
    chunk = await api.filesMedia(scope, path, offset, PREVIEW_CHUNK);
  }
  return new Blob(parts, { type: mimeOf(path, "") });
}

export function BinaryFilePreview({ scope, path, first }: { scope: FileScope; path: string; first: MediaContent }) {
  const kind = binaryPreview(path);
  const archive = kind === "zip" || kind === "docx" || kind === "pptx" || kind === "xlsx";
  const limit = (archive ? 24 : 64) * PREVIEW_CHUNK;
  const [enabled, enable] = useState(first.size <= 8 * PREVIEW_CHUNK);
  const [result, finish] = useState<Blob | ArchivePreview | string>();
  const [loaded, progress] = useState(0);
  const key = scopeKey(scope);
  useEffect(() => {
    if (!kind || !enabled || first.size > limit) return;
    const ctrl = new AbortController();
    const { signal } = ctrl;
    async function load() {
      const blob = await readBlob(scope, path, first, signal, progress);
      if (archive) {
        const { readArchive } = await import("./lib/officePreview");
        signal.throwIfAborted();
        return readArchive(blob, kind, signal);
      }
      return blob;
    }
    load().then(data => { if (!signal.aborted) finish(data); }, e => { if (!signal.aborted) finish(errorText(e)); });
    return () => ctrl.abort();
    // Scope objects can be recreated on every render. The key represents all their fields.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, path, first, kind, archive, limit, enabled]);
  if (first.size > limit) return <div className="fv-empty">超过 {bytes(limit)} 预览上限，请用默认程序打开。</div>;
  if (!enabled) return <div className="fv-empty"><button className="ghost" onClick={() => enable(true)}>加载预览 · {bytes(first.size)}</button></div>;
  if (typeof result === "string") return <div className="fv-empty err">无法预览。{result}</div>;
  if (!result) return <div className="fv-empty" role="status">{loaded === first.size ? "正在解析…" : "正在读取 " + bytes(loaded) + " / " + bytes(first.size)}</div>;
  if (!(result instanceof Blob)) return <DocumentPreview doc={result} />;
  return kind && !archive ? <Media blob={result} kind={kind} /> : null;
}
