import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { shortcutPlatform } from "../lib/shortcuts";
import type { Agent } from "@bindings/Agent";
import type { Capabilities } from "@bindings/Capabilities";
import type { DeliveryStatus } from "@bindings/DeliveryStatus";
import type { Run } from "@bindings/Run";
import type { RunDetail } from "@bindings/RunDetail";
import { api, ApiError, errorText } from "../api";
import { HeldFiles, MiniFiles, useHeld } from "../attach";
import { ErrorBox, Icon, Vendor, displayName } from "../components";
import { useSessionSources } from "../sessionSources";
import { useCompact } from "../contextusage";
import { useHubData, retryVendorCatalog } from "../hub";
import { useNodePlugins } from "../nodes";
import { imageRestriction, supportNote } from "../lib/attachments";
import { accountOf, effortOf } from "../lib/models";
import {
  accountsForNode,
  catalogForAgent,
  continuationImageLimited,
  continuationModel,
  continuationSendBlock,
  effortForModelPick,
  findModel,
  modelBindingStamp,
  resolveModelQuery,
  switchedAgentOverride,
  validateSelection,
  type CatalogModel,
  type SearchHit,
  type SwitchedAgentSnapshot,
} from "../lib/accountCatalog";
import {
  catalogRefreshBlockReason,
  currentCatalogRefresh,
  requestCatalogRefresh,
  useCatalogRefresh,
  vendorCatalogBlockReason,
} from "../lib/catalogSync";
import { selectionGateProblem } from "../lib/selectionGate";
import { runSessionModelSwitch } from "../lib/sessionSwitch";
import { selectionActionError } from "../lib/vendorSources";
import { useQuota } from "./Quota";
// `draft` is this file's word for the text being typed, so the module keeps the plural.
import * as drafts from "../lib/draft";
import { queueHeading } from "../lib/delivery";
import { t } from "../lib/i18n";
import { canSteer, composerAction, composerHint, composerPlaceholder } from "../lib/steer";
import { isImeEvent } from "../lib/ime";
import { mentionsFor, sessionMentionsFor, useMention } from "../mention";
import { ModelEffortPicks } from "../modelPick";
import { sendMessage } from "../outbox";
import { StateWord } from "../parts";
import type { TranscriptTurn } from "../session";
import { HeldSessionRefs, useSessionRefs } from "../sessionRef";
import { useSlash, type SlashMenuGroup } from "../slash";
import { PlanTasks, usePlanApproval } from "./Run";
import { isKickoff } from "../lib/messageText";
import { refusedTasks } from "../lib/unusable";

const QUEUE_OPEN = "crossagents.queueOpen";

/**
 * "接下来": messages from the orchestrator waiting for their turn, on the composer's top edge.
 * A person's own message never moves here — its row stays in the conversation, which says
 * 排队中 · 原因 on the bubble itself (docs/tasks/DELIVERY-AUDIT.md §2, §8 P0-1). These are shown
 * as they are; the hub owns when they go out.
 */
export function QueuePanel({ agent, queued, delivery }: { agent: Agent; queued: TranscriptTurn[]; delivery: DeliveryStatus }) {
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(QUEUE_OPEN) !== "0";
    } catch {
      return true;
    }
  });
  if (!queued.length) return null;

  const toggle = () => {
    setOpen(!open);
    try {
      localStorage.setItem(QUEUE_OPEN, open ? "0" : "1");
    } catch {
      // Remembered for this page only.
    }
  };

  return (
    <div className="queue">
      <button className="queue-head" onClick={toggle} aria-expanded={open}>
        <span className="disclosure" aria-hidden="true">
          {open ? "▾" : "▸"}
        </span>
        接下来 · {queued.length}
        <span className="muted small">{queueHeading(delivery.state, displayName(agent))}</span>
      </button>
      {open &&
        queued.map((turn) => (
          <div key={turn.message_id} className="queue-row">
            <span className="queue-kind" title="编排">
              编排
            </span>
            {!!turn.attachments?.length && <MiniFiles agent={agent.id} files={turn.attachments} />}
            {turn.input && <span className="queue-text">{isKickoff(turn.input) ? "开始新一轮" : turn.input.split("\n")[0]}</span>}
          </div>
        ))}
    </div>
  );
}

export function Composer({
  agent,
  capabilities,
  driver,
  delivery,
  draft,
  setDraft,
  plans,
  onPlanDone,
  mates,
}: {
  agent: Agent;
  capabilities: Capabilities | null;
  driver: string | null;
  /** The hub's delivery state: the one word on whether a message would wait (P1-4). */
  delivery: DeliveryStatus;
  draft: string;
  setDraft: (text: string) => void;
  plans: RunDetail[];
  onPlanDone: () => void;
  /** Agents @ offers, besides the models. */
  mates: Agent[];
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [modelChoices, setModelChoices] = useState<{ query: string; hits: SearchHit[]; source: string }>();
  const [switched, setSwitched] = useState<SwitchedAgentSnapshot<Agent>>();
  const [deferred, setDeferred] = useState<string[]>([]);
  const [keepNote, setKeepNote] = useState<string>();
  const ref = useRef<HTMLTextAreaElement>(null);
  const liveDraft = useRef(draft);
  liveDraft.current = draft;
  const plugins = useNodePlugins(agent.node);
  const quota = useQuota();
  const catalogRefresh = useCatalogRefresh();
  const { agents: allAgents } = useSessionSources();
  const pluginInfo = plugins.data?.find((p) => p.name === agent.plugin);
  const accountsLoaded = quota.data !== undefined;
  const nodeAccounts = accountsForNode(quota.data?.accounts ?? [], agent.node);
  // Right after an explicit switch the Hub's updated Agent answers before the transcript
  // refresh arrives; use its marker so the new model's capability applies immediately. Any
  // authoritative update (including a later effort change) ends the temporary snapshot.
  const currentAgent = switchedAgentOverride(agent, switched) ?? agent;
  const view = catalogForAgent(pluginInfo, currentAgent, accountOf(currentAgent), nodeAccounts, { accountsLoaded });
  const activeEffort = effortOf(currentAgent.config);
  const catalogDataReady = plugins.data !== undefined && accountsLoaded;
  const modelProblem =
    agent.plugin === "external" || !catalogDataReady
      ? undefined
      : validateSelection(view, currentAgent.model, activeEffort);
  const boundModel = findModel(view, currentAgent.model);
  const boundAttachmentModel = continuationModel(currentAgent.config, {
    id: currentAgent.model ?? undefined,
    name: boundModel?.name ?? currentAgent.model ?? undefined,
  });
  const selectionBlock = catalogRefreshBlockReason(catalogRefresh);
  const vendorBlock = vendorCatalogBlockReason(agent.plugin, pluginInfo?.model_revision, catalogRefresh);
  const gateSources = {
    plugins: plugins.data,
    ...(plugins.error ? { pluginsError: plugins.error } : {}),
    accounts: quota.data?.accounts,
    ...(quota.error ? { quotaError: quota.error } : {}),
    refresh: catalogRefresh,
    node: agent.node,
  };
  const gateBlock = (refresh: typeof catalogRefresh = catalogRefresh) =>
    selectionGateProblem({ ...gateSources, refresh }, agent.plugin);
  const modelSwitchBlock = gateBlock() ?? selectionBlock ?? vendorBlock;
  const dataGateBlock =
    modelSwitchBlock && modelSwitchBlock !== selectionBlock && modelSwitchBlock !== vendorBlock
      ? modelSwitchBlock
      : undefined;
  const sessionRefs = useSessionRefs(setError);
  const mention = useMention(ref, setDraft, [
    ...sessionMentionsFor(allAgents.data ?? [], sessionRefs.add, agent.id),
    ...mentionsFor(mates, (plugins.data ?? []).filter((p) => p.models.length > 0)),
  ]);
  const compact = useCompact(agent);
  const agentCommands = useHubData(() => api.agentCommands(agent.id), [agent.id],
    (e) => (e.type === "agent.status_changed" && e.data.id === agent.id) || (e.type === "agent.updated" && e.data.agent.id === agent.id));
  const groups: SlashMenuGroup[] = [
    {
      key: "crossagents",
      label: "CrossAgents 指令",
      commands: [
        {
          key: "compact",
          group: "crossagents",
          name: "compact",
          title: "压缩上下文",
          sub: "把历史压成摘要，腾出上下文",
          blocked: compact.blocked,
          run: () => void compact.compact(),
        },
      ],
    },
    {
      key: "agent",
      label: "agent 自带",
      note: agentCommands.error ? `获取失败：${agentCommands.error}` : agentCommands.data && !agentCommands.data.known ? (agentCommands.data.note ?? "这个驱动不报告自带指令") : undefined,
      commands: agentCommands.error || !agentCommands.data?.known ? [] : agentCommands.data.commands
        .filter((c) => c.name.toLowerCase() !== "compact")
        .map((c) => ({ key: `agent/${c.name}`, group: "agent", name: c.name, title: c.description ?? "", kind: c.kind })),
    },
  ];
  const slash = useSlash(ref, setDraft, groups);
  const running = delivery.state === "turn";
  const waiting = delivery.state !== "idle";
  const canInterrupt = running && capabilities?.interrupt !== false;
  const steer = canSteer(capabilities);
  const plan = plans.find((d) => !deferred.includes(d.run.id));
  const support = capabilities?.attachments ?? null;
  const files = useHeld(setError, support, driver, boundAttachmentModel);
  // Continuing a bound session keeps the capability it started with; a newer catalog's
  // same-ID image=false does not retroactively restrict attachments it already accepted.
  const attachmentImageLimited = continuationImageLimited({
    config: currentAgent.config,
    supportImage: support ? support.image : null,
  });
  const attachmentProblem = attachmentImageLimited
    ? imageRestriction(files.held, {
        id: boundAttachmentModel?.id ?? currentAgent.model ?? undefined,
        name: boundAttachmentModel?.name ?? currentAgent.model ?? undefined,
        image: false,
      })
    : undefined;
  const note = supportNote(support, driver);

  useEffect(() => {
    if (switched && (switched.agentId !== agent.id || modelBindingStamp(agent) !== switched.fromStamp)) {
      setSwitched(undefined);
    }
  }, [agent, switched]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [draft, plan]);

  useEffect(() => {
    if (!plan) ref.current?.focus();
  }, [agent.id, plan]);

  // Leaving the conversation unmounts the composer, so what was typed and attached is kept
  // under this agent's own key and comes back when you return (lib/draft.ts). Restored once
  // per conversation: a later render must not overwrite what is being typed now.
  const restored = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (restored.current === agent.id) return;
    restored.current = agent.id;
    const kept = drafts.read({ kind: "session", agent: agent.id });
    if (!kept) return;
    setDraft(kept.text);
    if (kept.held.length) files.restore(kept.held);
  }, [agent.id]);

  useEffect(() => {
    if (restored.current !== agent.id) return;
    const timer = setTimeout(() => {
      const out = drafts.write({ kind: "session", agent: agent.id }, { text: draft, title: "", held: files.held });
      setKeepNote(!out.kept && files.held.length ? t("draft.notKept") : out.dropped ? t("draft.filesTooBig", { n: out.dropped }) : undefined);
    }, 400);
    return () => clearTimeout(timer);
  }, [draft, files.held, agent.id]);

  /** Switches this session to a confirmed catalog model (real ID), never an alias guess. */
  async function switchModel(model: CatalogModel, source?: string) {
    setBusy(true);
    setError(undefined);
    try {
      const outcome = await runSessionModelSwitch({
        readDraft: () => liveDraft.current,
        ...(source !== undefined ? { source } : {}),
        prepare: () => {
          const blocked = gateBlock(currentCatalogRefresh());
          if (blocked) return { error: blocked };
          if (!pluginInfo || !catalogDataReady) {
            return { error: `当前驱动（${agent.plugin}）的模型目录尚未加载完成，请稍后再试` };
          }
          if (!view || view.loginMissing) {
            return { error: view?.problem ?? "当前登录不可用，请重新选择账号和模型" };
          }
          const problem = validateSelection(view, model.id, undefined);
          if (problem) return { error: problem.reason };
          const nextEffort = effortForModelPick(view, model.id, activeEffort);
          return { run: () => api.setModel(agent.id, model.id, nextEffort) };
        },
        onStale: () => setModelChoices(undefined),
      });
      if (!outcome.ok) {
        const cause = outcome.cause;
        setError(
          cause
            ? selectionActionError(errorText(cause), cause instanceof ApiError ? cause.status : undefined)
            : outcome.error,
        );
        if (cause instanceof ApiError && cause.status === 409) void requestCatalogRefresh();
        return;
      }
      setSwitched({
        agentId: agent.id,
        fromStamp: modelBindingStamp(agent),
        agent: outcome.updated,
      });
      setModelChoices(undefined);
      // Clear the draft only when it is still the one the switch was submitted with; edits
      // typed while the Hub answered remain in the composer.
      if (outcome.draftCleared) {
        setDraft("");
        drafts.forget({ kind: "session", agent: agent.id });
      }
    } finally {
      setBusy(false);
    }
  }

  /** `queue`: behind the running turn. `now`: interrupt it and send this. `steer`: into it. */
  async function send(mode: "queue" | "now" | "steer" = "queue") {
    const text = draft.trim();
    const held = files.held;
    const refs = sessionRefs.held;
    if ((!text && !held.length && !refs.length) || busy) return;
    // `/model <query>` switches this session's model from the composer without sending a turn.
    const slashModel = !held.length && !refs.length && agent.plugin !== "external" ? /^\/model\s+(.+)$/i.exec(text) : null;
    if (slashModel) {
      const query = slashModel[1].trim();
      setError(undefined);
      const blocked = gateBlock(currentCatalogRefresh());
      if (blocked) {
        setError(blocked);
        return;
      }
      if (!pluginInfo || !catalogDataReady) {
        setError(`当前驱动（${agent.plugin}）的模型目录尚未加载完成，请稍后再试`);
        return;
      }
      if (!view || view.loginMissing) {
        setError(view?.problem ?? "当前登录不可用，请重新选择账号和模型");
        return;
      }
      const resolution = resolveModelQuery(view, query);
      if (resolution.kind === "none") {
        setError(`当前驱动（${agent.plugin}）找不到匹配「${query}」的模型`);
        return;
      }
      if (resolution.kind === "choose") {
        // Fuzzy/ambiguous: show real candidates bound to this draft and wait for confirmation.
        setModelChoices({ query, hits: resolution.hits, source: draft });
        return;
      }
      await switchModel(resolution.model, draft);
      return;
    }
    // Continuing an existing session keeps its own binding; only an explicit switch validates
    // the catalog. Explicit model image limits still apply to attachments actually sent.
    const sendBlock = continuationSendBlock({ attachmentProblem });
    if (sendBlock) {
      setError(sendBlock);
      return;
    }
    setBusy(true);
    setError(undefined);
    // Shown at once (outbox.ts); a failure puts the text and files back here.
    setDraft("");
    files.clear();
    sessionRefs.clear();
    drafts.forget({ kind: "session", agent: agent.id });
    setKeepNote(undefined);
    try {
      const attachments = held.map(({ name, mime, data }) => ({ name, mime, data }));
      // A failure stays on this message's own row with a retry (P0-1, P2-6): the row keeps the
      // text and files, so nothing is put back in the composer and nothing is lost.
      await sendMessage(agent.id, text, { now: mode === "now", steer: mode === "steer", attachments, sessionRefs: refs });
    } catch {
      // Said on the row (outbox.ts), in the person's words.
    } finally {
      setBusy(false);
    }
  }

  async function interrupt() {
    try {
      await api.cancelAgent(agent.id);
    } catch (err) {
      setError(errorText(err));
    }
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (isImeEvent(e)) return;
    if (e.key === "Escape") {
      if (canInterrupt) {
        e.preventDefault();
        void interrupt();
      }
      return;
    }
    const action = composerAction({ key: e.key, ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey, busy: waiting, steer });
    if (!action) return;
    e.preventDefault();
    // A driver that cannot steer answers Ctrl+Enter with "queue" (lib/steer.ts).
    void send(action === "interrupt-send" ? "now" : action === "steer" ? "steer" : "queue");
  }

  if (plan) {
    return <PlanDock key={plan.run.id} run={plan.run} onDone={onPlanDone} onReply={() => setDeferred([...deferred, plan.run.id])} />;
  }

  return (
    <div className="composer-wrap">
      {error && <ErrorBox error={error} />}
      {attachmentProblem && !error && <ErrorBox error={attachmentProblem} />}
      {modelProblem && !error && !attachmentProblem && (
        <div className="small dim" role="status">
          {modelProblem.reason} 现有会话继续沿用原绑定；如需更换可在模型菜单中重新选择。
        </div>
      )}
      {catalogRefresh.pending && <div className="small dim" role="status">模型目录刷新中，请稍候…</div>}
      {catalogRefresh.phase === "failed" && (
        <div className="small danger" role="alert">
          {selectionBlock}{" "}
          <button className="ghost small" type="button" onClick={() => void requestCatalogRefresh()}>
            重试刷新
          </button>
        </div>
      )}
      {vendorBlock && !catalogRefresh.pending && catalogRefresh.phase !== "failed" && (
        <div className="small danger" role="alert">
          {vendorBlock}{" "}
          <button className="ghost small" type="button" onClick={() => void retryVendorCatalog()}>
            重新同步
          </button>
        </div>
      )}
      {dataGateBlock && !catalogRefresh.pending && catalogRefresh.phase !== "failed" && (
        <div className="small danger" role="alert">
          {dataGateBlock}{" "}
          <button className="ghost small" type="button" onClick={() => void requestCatalogRefresh()}>
            重试读取目录
          </button>
        </div>
      )}
      {compact.error && <ErrorBox error={compact.error} />}
      {plans.length > 0 && (
        <button className="dock-recall" onClick={() => setDeferred([])}>
          <span className="disclosure" aria-hidden="true">
            ▴
          </span>
          Plan 待审批 · {plans[0].run.plan.length} 个任务 · 展开审批
        </button>
      )}
      <div
        className={`composer ${sessionRefs.dragOver ? "drop-session-over" : ""}`}
        onDrop={(e) => {
          if (!sessionRefs.onDrop(e)) files.onDrop(e);
        }}
        onDragOver={(e) => {
          sessionRefs.onDragOver(e);
          files.onDragOver(e);
        }}
        onDragLeave={sessionRefs.onDragLeave}
      >
        {sessionRefs.dragOver && <div className="composer-drop-hint">松手引用该会话（只读上下文）</div>}
        {slash.menu}
        {mention.menu}
        {modelChoices && (
          <div className="model-choices" role="group" aria-label="选择要切换的模型">
            <span className="small muted">「{modelChoices.query}」需要确认模型，请选择要切换到的真实模型：</span>
            {modelChoices.hits.map((hit) => (
              <button
                key={hit.model.id}
                type="button"
                className="chip"
                title={hit.model.id}
                onClick={() => void switchModel(hit.model, modelChoices.source)}
              >
                {hit.model.name} · {hit.model.id}
              </button>
            ))}
            <button type="button" className="ghost small" onClick={() => setModelChoices(undefined)}>
              取消
            </button>
          </div>
        )}
        <HeldSessionRefs refs={sessionRefs.held} onRemove={sessionRefs.remove} onCycleMode={sessionRefs.cycleMode} />
        <HeldFiles files={files.held} onRemove={files.remove} />
        {keepNote && <div className="small dim">{keepNote}</div>}
        <textarea
          {...slash.textarea}
          onPaste={files.onPaste}
          ref={ref}
          rows={1}
          value={draft}
          onChange={(e) => {
            const next = e.target.value;
            setDraft(next);
            setModelChoices((choices) => choices && choices.source === next ? choices : undefined);
            slash.sync();
            mention.sync();
          }}
          onClick={() => {
            slash.sync();
            mention.sync();
          }}
          onKeyDown={(e) => slash.onKeyDown(e) || mention.onKeyDown(e) || onKey(e)}
          placeholder={composerPlaceholder({ name: displayName(agent), state: delivery.state, steer, platform: shortcutPlatform })}
        />
        <div className="bar">
          {agent.plugin === "external" ? (
            <span className="chip">
              <Vendor plugin={agent.plugin} model={agent.model} />
            </span>
          ) : (
            <ModelEffortPicks agent={currentAgent} />
          )}
          {capabilities?.resume && (
            <span className="chip" tabIndex={0} title="可恢复：这个会话的进程停了或 hub 重启后，下次发消息会用同一个 session id 接着聊，上下文还在" aria-label="可恢复：进程停止后，下次发消息会接着同一个会话，上下文还在">
              可恢复
            </span>
          )}
          <div className="spacer" />
          {agent.plugin !== "external" && files.picker}
          {/* One button: stop while it works and nothing is typed, else send (which queues). */}
          {canInterrupt && !draft.trim() && !files.held.length && !sessionRefs.held.length ? (
            <button className="primary send" onClick={interrupt} title="中断本轮（Esc）" aria-label="中断本轮">
              <Icon name="stop" size={14} />
            </button>
          ) : (
            <button
              className="primary send"
              disabled={busy || Boolean(attachmentProblem) || (!draft.trim() && !files.held.length && !sessionRefs.held.length)}
              onClick={() => send()}
              aria-label="发送"
              title={attachmentProblem ?? (draft.trim().startsWith("/model") ? modelSwitchBlock : undefined)}
            >
              <Icon name="send" size={16} />
            </button>
          )}
        </div>
      </div>
      <div className="composer-hint">
        {note && <span>{note} · </span>}
        {compact.busy ? "压缩中…" : composerHint({ state: delivery.state, steer, interrupt: canInterrupt, platform: shortcutPlatform })}
      </div>
    </div>
  );
}

/**
 * A plan waiting for approval, docked where the composer is (the draft is kept). Keys: 1
 * approve, 2 reject with a reason, 3 or Esc reply to the planner first.
 */
function PlanDock({ run, onDone, onReply }: { run: Run; onDone: () => void; onReply: () => void }) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const ref = useRef<HTMLDivElement>(null);
  const choices = usePlanApproval(run, busy);
  const catalogRefresh = useCatalogRefresh();

  useEffect(() => ref.current?.focus(), []);

  async function act(action: () => Promise<unknown>) {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      onDone();
    } catch (err) {
      // A task the hub will not hand out says why on its own row (usePlanApproval refuses);
      // anything else is about the run as a whole.
      const text = selectionActionError(errorText(err), err instanceof ApiError ? err.status : undefined);
      if (!Object.keys(refusedTasks(text, run.plan.map((t) => t.key))).length) setError(text);
    } finally {
      setBusy(false);
    }
  }
  const approve = () => choices.ready && act(choices.approve);

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    if (rejecting || busy || e.target !== e.currentTarget) return;
    if (e.key === "1") approve();
    else if (e.key === "2") setRejecting(true);
    else if (e.key === "3" || e.key === "Escape") onReply();
    else return;
    e.preventDefault();
  }

  return (
    <div className="composer-wrap">
      <div className="plan-dock" tabIndex={-1} ref={ref} onKeyDown={onKey} role="dialog" aria-label="Plan 待审批">
        <header>
          <StateWord state={{ glyph: "○", word: "Plan 待审批", tone: "warn", bucket: "needs_you", live: false }} />
          <span className="muted small">{run.plan.length} 个任务</span>
          <span className="spacer" />
          <a className="small" href={`#/runs/${run.id}`}>
            {run.title}
          </a>
        </header>
        <div className="plan-dock-body">
          {catalogRefresh.pending && <div className="small dim" role="status">模型目录刷新中，请稍候…</div>}
          {catalogRefresh.phase === "failed" && (
            <div className="small danger" role="alert">
              {catalogRefreshBlockReason(catalogRefresh)}{" "}
              <button type="button" className="ghost small" onClick={() => void requestCatalogRefresh()}>
                重试刷新模型目录
              </button>
            </div>
          )}
          <PlanTasks run={run} pick={choices.pick} />
          {run.note && <div className="small muted plan-dock-note">上次驳回：{run.note}</div>}
          {choices.settings}
        </div>
        <footer>
          {rejecting ? (
            <>
              <textarea rows={2} autoFocus placeholder="驳回理由（必填），会转给 Planner" value={reason} onChange={(e) => setReason(e.target.value)} />
              <button className="danger" disabled={busy || !reason.trim()} onClick={() => act(() => api.rejectRun(run.id, { reason: reason.trim() }))}>
                驳回
              </button>
              <button className="ghost" onClick={() => setRejecting(false)}>
                取消
              </button>
            </>
          ) : (
            <>
              <button className="primary" disabled={busy || !choices.ready} onClick={approve}>
                <kbd>1</kbd> 批准并开工
              </button>
              <button disabled={busy} onClick={() => setRejecting(true)}>
                <kbd>2</kbd> 驳回并说明
              </button>
              <button className="ghost" onClick={onReply}>
                <kbd>3</kbd> 先回复协调者
              </button>
            </>
          )}
        </footer>
        {error && <ErrorBox error={error} />}
      </div>
    </div>
  );
}
