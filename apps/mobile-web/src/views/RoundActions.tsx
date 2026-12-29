import { useEffect, useRef, useState } from "react";
import type { Run } from "../../../../bindings/Run";
import type { ChangesResponse } from "../../../../bindings/ChangesResponse";
import type { HubTransport } from "../transport";
import { landingProblem } from "../../../shared/workLanding";
import { request, runPath } from "../workPlan";

export function Landing({ run, transport, refresh }: { run: Run; transport: HubTransport; refresh: () => void }) {
  const [diff, setDiff] = useState<ChangesResponse>();
  const [mode, select] = useState<"merge" | "squash">();
  const [error, fail] = useState("");
  const [busy, pending] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const problem = landingProblem(error, run);
  async function load(land: boolean) {
    if (active.current) return;
    const ctrl = (active.current = new AbortController());
    pending(true);
    fail("");
    try {
      const latest = await request<ChangesResponse>(transport, runPath(run) + "/diff", undefined, ctrl.signal);
      setDiff(latest);
      if (land && mode) {
        if (
          !diff?.diff.trim() ||
          latest.truncated ||
          latest.diff !== diff.diff ||
          latest.head !== diff.head ||
          latest.base !== diff.base
        )
          throw Error("分支内容有变化，请重新检查。");
        await request(transport, runPath(run) + "/land", { mode }, ctrl.signal);
        refresh();
      }
    } catch (e) {
      if (!ctrl.signal.aborted) fail(e instanceof Error ? e.message : String(e));
    } finally {
      select(undefined);
      active.current = null;
      pending(false);
    }
  }
  if (run.landed)
    return (
      <p>
        已合并至 {run.base_branch} · {run.landed.reference}
      </p>
    );
  if (run.in_place || !run.branch || !run.base_branch) return null;
  return (
    <section className="work-box">
      <strong>分支合并</strong>
      <code>
        {run.branch} → {run.base_branch}
      </code>
      <button className="work-link" disabled={busy} onClick={() => void load(false)}>
        {busy ? "正在处理…" : diff ? "重新检查改动" : "查看改动"}
      </button>
      {diff && (
        <>
          <pre>{diff.diff.trim() || "没有待合并的内容"}</pre>
          {diff.truncated ? (
            <p>改动过长，请在桌面端查看完整内容后处理。</p>
          ) : (
            !!diff.diff.trim() &&
            (mode ? (
              <>
                <p>
                  确认{mode === "merge" ? "合并" : "压缩合并"}到 {run.base_branch}？此操作会写入仓库。
                </p>
                <div className="work-fields">
                  <button className="action-primary" disabled={busy} onClick={() => void load(true)}>
                    确认合并
                  </button>
                  <button className="work-link" disabled={busy} onClick={() => select(undefined)}>
                    取消
                  </button>
                </div>
              </>
            ) : (
              <div className="work-fields">
                <button className="work-link" disabled={busy} onClick={() => select("merge")}>
                  合并分支
                </button>
                <button className="work-link" disabled={busy} onClick={() => select("squash")}>
                  压缩合并
                </button>
              </div>
            ))
          )}
        </>
      )}
      {error && (
        <div role="alert">
          {problem.summary}
          {problem.files.map((file, i) => (
            <div key={i}>
              <code>{file}</code>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

// A follow-up goes to the group's existing lead. Only the lead may invoke run_next.
export function ContinueWork({
  lead,
  transport,
  refresh,
}: {
  lead: string;
  transport: HubTransport;
  refresh: () => void;
}) {
  const [text, setText] = useState("");
  const [busy, pending] = useState(false);
  const [note, report] = useState("");
  const message = useRef<{ text: string; id: string } | undefined>(undefined);
  async function send() {
    const goal = text.trim();
    if (!goal || busy) return;
    pending(true);
    report("");
    try {
      if (message.current?.text !== goal) message.current = { text: goal, id: crypto.randomUUID() };
      await request(transport, "/v1/agents/" + encodeURIComponent(lead) + "/messages", {
        text: goal,
        client_message_id: message.current.id,
      });
      setText("");
      message.current = undefined;
      report("已发给协调者，可打开会话跟进。");
      refresh();
    } catch (e) {
      report(String(e));
    } finally {
      pending(false);
    }
  }
  return (
    <details className="work-box">
      <summary>在此工作组继续</summary>
      <textarea
        rows={3}
        aria-label="下一轮目标"
        placeholder="向协调者提问，或说明下一轮目标"
        disabled={busy}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <button className="action-primary" disabled={busy || !text.trim()} onClick={() => void send()}>
        发送给协调者
      </button>
      {note && <p role="status">{note}</p>}
    </details>
  );
}
