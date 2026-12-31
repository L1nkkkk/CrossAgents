import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
// Bundle the reviewed renderer, never load a remote extension into the paired PWA.
import { mountCanvas } from "../../../../extensions/canvas/gui/runtime.js";
import "./canvasReply.css";

function Surface({ text, state }: { text: string; state: Map<string, unknown> }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => mountCanvas(box.current!, text, state), [text, state]);
  return <div ref={box} />;
}

export default function CanvasReply({ text, source }: { text: string; source: ReactNode }) {
  const state = useMemo(() => new Map<string, unknown>(), [text]);
  const [raw, setRaw] = useState(false);
  const [large, setLarge] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (large) dialog.current?.showModal();
  }, [large]);
  const card = (
    <section className="mobile-canvas">
      <div className="mobile-canvas-bar">
        <strong>Canvas</strong>
        <button type="button" onClick={() => setRaw(!raw)}>
          {raw ? "交互" : "源码"}
        </button>
        <button type="button" onClick={() => setLarge(!large)}>
          {large ? "退出放大" : "放大"}
        </button>
      </div>
      {raw ? source : <Surface text={text} state={state} />}
    </section>
  );
  return large ? (
    <dialog className="mobile-canvas-dialog" ref={dialog} onCancel={() => setLarge(false)}>
      {card}
    </dialog>
  ) : (
    card
  );
}
