import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Run } from "@bindings/Run";
import { navigate } from "./App";
import { api, errorText } from "./api";
import { ErrorBox } from "./components";
import { t } from "./lib/i18n";
import { retryVendorCatalog, useHubData } from "./hub";
import { createReviewSession, reviewCatalog, reviewCreationBlocked, reviewEntry, reviewProblem, reviewPrompt, reviewSessions, type Reviewer } from "./lib/workReview";
import { catalogSelectionBlockReason, currentCatalogRefresh, useCatalogRefresh, requestCatalogRefresh, vendorCatalogBlockReason } from "./lib/catalogSync";
import { captureSubmissionScope, selectionGateHasReadProblem, selectionGateProblem, submissionScopeChanged } from "./lib/selectionGate";
import { accountNodeId, useNodePlugins } from "./nodes";
import { sendMessage } from "./outbox";
import { ReviewerPicker } from "./ReviewerPicker";
import { useQuota } from "./views/Quota";

/** A second opinion on an unmerged branch. This does not reopen the run or submit a task verdict. */
export function WorkReviewDialog({ run, close }: { run: Run; close: () => void }) {
  const node = accountNodeId(run);
  const liveNode = useRef(node);
  liveNode.current = node;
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
  const catalogRefresh = useCatalogRefresh();
  const catalog = reviewCatalog(
    plugins.data ?? [],
    (quota.data?.accounts ?? []).filter((a) => accountNodeId(a) === node),
    { vendorError: (plugin) => vendorCatalogBlockReason(plugin.name, plugin.model_revision, catalogRefresh) },
  );
  const session = pick?.kind === "session" ? sessions.find((s) => s.agent.id === pick.id) : undefined;
  const target = session ?? reviewEntry(catalog, pick);
  const problem = pick?.kind === "model" ? reviewProblem(catalog, pick) : undefined;
  const pickPlugin = pick?.kind === "model" ? (plugins.data ?? []).find((p) => p.name === pick.plugin) : undefined;
  const vendorBlock = pick?.kind === "model"
    ? vendorCatalogBlockReason(pick.plugin, pickPlugin?.model_revision, catalogRefresh)
    : undefined;
  const entryBlocked = target && "plugin" in target && target.blocked ? t(target.blocked.key) : undefined;
  const blockedReason = session?.blocked ?? problem?.reason ?? entryBlocked;
  // Creating a new review session is a new model selection: it waits for the current
  // connection/node's plugin + quota snapshots, matching generations and source state. An
  // existing session review stays on its own path and is only checked for claim/busy state.
  const gateReason =
    pick?.kind === "model"
      ? selectionGateProblem(
          {
            plugins: plugins.data,
            ...(plugins.error ? { pluginsError: plugins.error } : {}),
            accounts: quota.data?.accounts,
            ...(quota.error ? { quotaError: quota.error } : {}),
            refresh: catalogRefresh,
            node,
          },
          pick.plugin,
        )
      : undefined;
  const refreshBlocked = reviewCreationBlocked(pick, catalogRefresh.blocked || !!gateReason);
  const refreshReason =
    pick?.kind === "model"
      ? gateReason ?? catalogSelectionBlockReason(pick.plugin, pickPlugin?.model_revision, catalogRefresh)
      : undefined;

  async function start() {
    const current = captureSubmissionScope(node, () => liveNode.current);
    if (!current()) return setError(submissionScopeChanged);
    if (!pick || !target || target.blocked || problem || reviewCreationBlocked(pick, catalogRefresh.blocked || !!gateReason) || busy) return;
    if (pick.kind === "model") {
      const fresh = selectionGateProblem(
        {
          plugins: plugins.data,
          ...(plugins.error ? { pluginsError: plugins.error } : {}),
          accounts: quota.data?.accounts,
          ...(quota.error ? { quotaError: quota.error } : {}),
          refresh: currentCatalogRefresh(),
          node,
        },
        pick.plugin,
      );
      if (fresh) {
        setError(fresh);
        return;
      }
    }
    setBusy(true);
    setError(undefined);
    try {
      const text = reviewPrompt(run, focus);
      let id: string;
      if (pick.kind === "model") {
        id = await createReviewSession(run, pick, api.createAgent, () => { if (current()) void requestCatalogRefresh(); });
        if (!current()) throw new Error(submissionScopeChanged);
        // The new chat owns delivery, including retry with the same client message id.
        void sendMessage(id, text).catch(() => {});
      } else {
        id = pick.id;
        // /chat rechecks the claim on the hub. Never push into a session held by a different Work.
        await api.chat(id, { text, restore: !!session?.agent.archived_at });
        if (!current()) throw new Error(submissionScopeChanged);
      }
      close();
      navigate("s", id);
    } catch (err) {
      setError(current() ? errorText(err) : submissionScopeChanged);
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
        <ErrorBox error={error || problem?.reason || candidates.error || plugins.error || quota.error || refreshReason} />
        {blockedReason && !error && !problem && <p className="small danger" role="alert">{blockedReason}</p>}
        <div className="row" style={{ justifyContent: "flex-end" }}>
          {catalogRefresh.phase === "failed" && pick?.kind !== "session" && (
            <button className="ghost small" onClick={() => void requestCatalogRefresh()}>重试刷新模型目录</button>
          )}
          {gateReason &&
            selectionGateHasReadProblem(gateReason) &&
            !vendorBlock &&
            catalogRefresh.phase !== "failed" &&
            pick?.kind === "model" && (
              <button className="ghost small" onClick={() => void requestCatalogRefresh()}>重试读取模型目录</button>
            )}
          {vendorBlock && !catalogRefresh.pending && catalogRefresh.phase !== "failed" && pick?.kind === "model" && (
            <button className="ghost small" onClick={() => void retryVendorCatalog()}>重新同步官方源</button>
          )}
          <button className="ghost" disabled={busy} onClick={close}>取消</button>
          <button className="primary" disabled={busy || refreshBlocked || !target || !!target.blocked || !!problem} onClick={start}>
            {busy ? "发送中…" : session?.agent.archived_at ? "恢复并审核" : "发起审核"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
