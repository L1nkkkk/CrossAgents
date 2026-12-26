import { useState } from "react";
import { createPortal } from "react-dom";
import type { Run } from "@bindings/Run";
import { navigate } from "./App";
import { api, errorText } from "./api";
import { ErrorBox } from "./components";
import { useHubData } from "./hub";
import { reviewCatalog, reviewEntry, reviewPrompt, reviewRequest, reviewSessions, type Reviewer } from "./lib/workReview";
import { accountNodeId, useNodePlugins } from "./nodes";
import { sendMessage } from "./outbox";
import { ReviewerPicker } from "./ReviewerPicker";
import { useQuota } from "./views/Quota";

/** A second opinion on an unmerged branch. This does not reopen the run or submit a task verdict. */
export function WorkReviewDialog({ run, close }: { run: Run; close: () => void }) {
  const node = accountNodeId(run);
  const plugins = useNodePlugins(node);
  const quota = useQuota();
  const candidates = useHubData(
    () => api.sessionCandidates(run.repo).then((r) => r.sessions),
    [run.repo],
    (e) => e.type.startsWith("agent.") || e.type === "run.status_changed",
  );
  const [pick, setPick] = useState<Reviewer>();
  const [focus, setFocus] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const sessions = reviewSessions((candidates.data ?? []).filter((s) => accountNodeId(s.agent) === node), run.repo);
  const catalog = reviewCatalog(plugins.data ?? [], (quota.data?.accounts ?? []).filter((a) => accountNodeId(a) === node));
  const session = pick?.kind === "session" ? sessions.find((s) => s.agent.id === pick.id) : undefined;
  const target = session ?? reviewEntry(catalog, pick);

  async function start() {
    if (!pick || !target || target.blocked || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const text = reviewPrompt(run, focus);
      let id: string;
      if (pick.kind === "model") {
        const agent = await api.createAgent(reviewRequest(run, pick));
        id = agent.id;
        // The new chat owns delivery, including retry with the same client message id.
        void sendMessage(id, text).catch(() => {});
      } else {
        id = pick.id;
        // /chat rechecks the claim on the hub. Never push into a session held by a different Work.
        await api.chat(id, { text, restore: !!session?.agent.archived_at });
      }
      close();
      navigate("s", id);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  return createPortal(
    <div className="dialog-backdrop" onMouseDown={(e) => { if (!busy && e.target === e.currentTarget) close(); }}
      onKeyDown={(e) => { if (!busy && !e.defaultPrevented && e.key === "Escape") close(); }}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label="审核分支改动">
        <h2>审核分支改动</h2>
        <p className="small" style={{ overflowWrap: "anywhere" }}><code>{run.branch}</code> 相对 <code>{run.base_branch}</code> 的改动</p>
        <div inert={busy}>
          <ReviewerPicker sessions={sessions} catalog={catalog} value={pick} onChange={(next) => { setPick(next); setError(undefined); }} />
        </div>
        <p className="setting-hint">
          {session ? "沿用所选会话的模型、权限和上下文，标题会更新为本次审核主题。" : "选择模型会在本仓库新建会话。"}
          将请它只读审核，意见在会话中查看。不会自动合并。
        </p>
        <textarea aria-label="审核重点" placeholder="审核重点（可选），例如回滚时是否会丢失配置" rows={3}
          autoFocus disabled={busy} value={focus} onChange={(e) => setFocus(e.target.value)} />
        <ErrorBox error={error || candidates.error || plugins.error || quota.error} />
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button className="ghost" disabled={busy} onClick={close}>取消</button>
          <button className="primary" disabled={busy || !target || !!target.blocked} onClick={start}>
            {busy ? "发送中…" : session?.agent.archived_at ? "恢复并审核" : "发起审核"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
