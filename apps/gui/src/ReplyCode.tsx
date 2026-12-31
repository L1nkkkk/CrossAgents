import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { Code2, Maximize2, Minimize2, Workflow } from "lucide-react";
import { MermaidBlock } from "./mermaid";
import "./replyCode.css";

const HtmlPreview = lazy(() => import("./HtmlPreview"));

export function PreviewDialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog className="reply-dialog" ref={dialog} aria-label={title}
      onCancel={close} onClick={(e) => { if (e.target === e.currentTarget) close(); }}>
      {children}
    </dialog>
  );
}

export function ReplyCode({ lang, text, incomplete, copy }: {
  lang: string; text: string; incomplete?: boolean; copy: ReactNode;
}) {
  const [source, setSource] = useState(false);
  const [reservedHeight, setReservedHeight] = useState<number>();
  const large = reservedHeight !== undefined;
  const box = useRef<HTMLElement>(null);
  const format = lang.toLowerCase();
  const diagram = format === "mermaid";
  const html = format === "html" || format === "htm";
  const label = diagram ? "Mermaid" : html ? "HTML" : lang || "代码";
  const canPreview = (diagram || html) && !incomplete;
  const preview = canPreview && !source;
  const card = (
    <section className="reply-code" aria-label={label} ref={box}>
      <div className="reply-bar">
        {diagram ? <Workflow size={15} /> : <Code2 size={15} />}
        <strong>{label}</strong>
        {canPreview && <div className="reply-switch">
          <button type="button" aria-pressed={preview} onClick={() => setSource(false)}>{html ? "静态预览" : "图表"}</button>
          <button type="button" aria-pressed={!preview} onClick={() => setSource(true)}>源码</button>
        </div>}
        {copy}
        <button type="button" title={large ? "退出放大 (Esc)" : "放大查看"} aria-label={large ? "退出放大" : "放大查看"}
          onClick={() => setReservedHeight(large ? undefined : box.current?.offsetHeight)}>
          {large ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>
      </div>
      {!preview ? <pre>{text}</pre> : diagram ? <MermaidBlock text={text} managed /> :
        <Suspense fallback={<div className="preview-note">正在准备预览…</div>}>
          <HtmlPreview text={text} />
        </Suspense>}
    </section>
  );
  return large ? <>
    <div style={{ height: reservedHeight, margin: ".65em 0 1em" }} />
    <PreviewDialog title={label} close={() => setReservedHeight(undefined)}>{card}</PreviewDialog>
  </> : card;
}
