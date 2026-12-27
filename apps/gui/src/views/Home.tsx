import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { Agent } from "@bindings/Agent";
import type { ImportableSession } from "@bindings/ImportableSession";
import type { PluginInfo } from "@bindings/PluginInfo";
import type { SessionCandidate } from "@bindings/SessionCandidate";
import { api, ApiError, errorText } from "../api";
import { HeldFiles, useHeld, type Held } from "../attach";
import { imageRestriction } from "../lib/attachments";
import { sendMessage } from "../outbox";
import { navigate } from "../App";
import { Avatar, BrandMark, ErrorBox, Field, Icon, VendorMark, agentLine, agentTitle, displayName, hueOf, relationText, sessionLabel, useAgents } from "../components";
import { catalogResourceSnapshots, retryVendorCatalog, useHubData, waitForSourceRefresh } from "../hub";
import { CENTRE_MACHINE } from "../lib/sidebarTree";
import { accountNodeId, agentMachineKey, nodeHasCapability, normalizeNodeOs, selectNode, useNodePlugins, useNodes, useSelectedNode } from "../nodes";
import { OsIcon } from "../osIcon";
import { useConnectionState } from "../lib/useConnection";
import { t } from "../lib/i18n";
import { isImeEvent } from "../lib/ime";
import { modelDisplay } from "../lib/modelDisplay";
import { favoriteKey, toggleFavorite, useModelFavorites } from "../lib/modelFavorites";
import { cursorMode, modelReasoningOf, reasoningModels, usesVariantReasoning } from "../lib/reasoning";
import { ReasoningPicks } from "../reasoningPicks";
import { importedWorkerSelectionProblem, retainedWorkerChoice, workerScopeKey, workSubmitPreflight, type ReasoningChoice } from "../lib/workerModels";
import { leadEffortWrite, submitWorkSequence, workVendorPlugins, type SubmitLead, type SubmitReviewer } from "../lib/workSubmitFlow";
import { captureDraft, retainSubmittedDraft, type DraftSnapshot, type RetainedDraft } from "../lib/draftSnapshot";
import { homeChoicesForDraft, homeEffortDraft, runHomeLeadingCandidate, type HomeModelChoices } from "../lib/homeFlow";
import { captureSubmissionScope, selectionGateHasReadProblem, selectionGateProblem, submissionScopeChanged } from "../lib/selectionGate";
import { effortOf, prettyModel, shortModelLabel, vendorLabel, workerModelFor, accountOf } from "../lib/models";
import { chatBody, newChatRequest, resolveChoiceAccount, runSessionFields, sessionStateKey, usabilityOf } from "../lib/sessionChoice";
import { bypassOnlyReasonOf, configWithPermission, permissionOf, type PermissionChoice } from "../lib/permission";
import { PermissionPicks, applyPermission } from "../permissionPicks";
import * as draft from "../lib/draft";
import { useQuota } from "./Quota";
import { ReviewerPicker } from "../ReviewerPicker";
import { reviewCatalog, reviewEntry, reviewProblem, type Reviewer } from "../lib/workReview";
import { selectionActionError } from "../lib/vendorSources";
import {
  boundModelImage,
  catalogForAgent,
  findModel,
  firstOfferedModel,
  loginGroups,
  modelCandidateScope,
  modelSearchText,
  modelSubText,
  rememberConfirmedModel,
  resolveMentionModelQuery,
  resolveScopedModelQuery,
  validateModelCandidate,
  validateSelection,
  type CatalogModel,
  type CatalogView,
  type ModelCandidateScope,
  type ScopedCatalogGroup,
  type ScopedModelHit,
  type ScopedModelQuery,
  type SelectionProblem,
} from "../lib/accountCatalog";
import {
  catalogRefreshBlockReason,
  currentCatalogRefresh,
  requestCatalogRefresh,
  useCatalogRefresh,
  vendorCatalogBlockReason,
} from "../lib/catalogSync";
import { PRESETS, presetPolicy, type Preset } from "../lib/policy";
import { ChipMenu, type MenuItem } from "../menu";
import { mentionsFor, sessionMentionsFor, useMention } from "../mention";
import { HeldSessionRefs, useSessionRefs, type HeldSessionRef } from "../sessionRef";
import { QuestionCards } from "../questions";
import { RemoteDirPicker } from "../RemoteDirPicker";
import { CHATS, homeOf, isChat, selectWorkspace, useSelectedWorkspace, useWorkspaces, wsKey, wsName } from "../workspace";

const DRAFT: draft.Where = { kind: "home" };
const PRESET_KEY = "crossagents.preset";
const LEAD_KEY = "crossagents.lead";
const MODE_KEY = "crossagents.mode";
const CHAT_MODEL_KEY = "crossagents.chatModel";
const EFFORT_KEY = "crossagents.chatEffort";

/** Who leads a new run: an agent that exists, or a model to make one for. */
type Lead = { kind: "agent"; name: string } | ({ kind: "model" } & Choice);

/** A model to run on, and which login of its vendor pays for it (absent: the default one). */
type Choice = { plugin: string; model: string; account?: string };

/** A candidate hit bound to the connection/node/login/catalog generation it was found in. */
type PendingModelHit = ScopedModelHit & { scope?: ModelCandidateScope };

/** A chat with one agent, or a run a lead plans and a team carries out. */
type Mode = "chat" | "run";

function load<T>(key: string, fallback: T, ok: (v: unknown) => boolean): T {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    return ok(v) ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}

function save(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Not remembered; fine.
  }
}

function shortAgo(iso: string): string {
  const diff = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (Number.isNaN(diff) || diff < 60) return "刚刚";
  const mins = Math.floor(diff / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

function shortImportTitle(title: string, fallbackId: string): string {
  const s = (title || fallbackId.slice(0, 8)).trim();
  return s.length > 22 ? `${s.slice(0, 22)}…` : s;
}

/**
 * Start page, quiet like Claude Code's: a greeting and one composer. Where (a workspace) and
 * who leads (a model or an agent) are chips in the composer. Picking a model is enough: the
 * page reuses or creates the agents the run needs, and the lead recruits the rest itself.
 * Everything else waits behind the options button.
 */
export type HomeStartedTarget =
  | { kind: "session"; id: string }
  | { kind: "run"; id: string };

export function HomeView({
  compact = false,
  onStarted,
}: {
  /** Compact narrow-panel layout for Classic mode: full features, tighter chrome and wrapping chips. */
  compact?: boolean;
  /** Optional callback when a chat session or work run starts (defaults to top-level `navigate`). */
  onStarted?: (target: HomeStartedTarget) => void;
} = {}) {
  const agents = useAgents();
  const nodes = useNodes();
  const selectedNode = useSelectedNode();
  const remoteNodes = (nodes.data ?? []).filter((n) => !n.local);
  const localNode = (nodes.data ?? []).find((n) => n.local);
  const activeRemote = selectedNode
    ? remoteNodes.find((n) => n.id === selectedNode || n.name === selectedNode)
    : undefined;
  const activeNodeId = activeRemote?.id ?? "";
  const isRemoteNode = !!activeRemote;
  const remoteSupportsWorkspaces = !isRemoteNode || nodeHasCapability(activeRemote, "workspaces");
  const plugins = useNodePlugins(activeNodeId);
  const scope = useSelectedWorkspace();
  const { list: all } = useWorkspaces();
  const targetMachineKey = activeNodeId || CENTRE_MACHINE;
  const everyoneAll = (agents.data ?? []).filter((a) => !a.archived_at);
  const machineAgents = everyoneAll.filter((a) => agentMachineKey(a) === targetMachineKey);
  // Projects scoped to the currently selected execution machine (centre or remote node).
  const list = (() => {
    const map = new Map<string, { key: string; path: string; name: string }>();
    if (!isRemoteNode) {
      for (const w of all) {
        if (w.key === CHATS) continue;
        if (w.runs.length > 0 || w.agents.some((a) => agentMachineKey(a) === CENTRE_MACHINE)) {
          map.set(w.key, { key: w.key, path: w.path, name: w.name });
        }
      }
    }
    for (const a of machineAgents) {
      if (isChat(a)) continue;
      const h = homeOf(a);
      if (!h) continue;
      const k = wsKey(h);
      if (!map.has(k)) map.set(k, { key: k, path: h, name: wsName(h) });
    }
    return [...map.values()].sort((a, b) => a.key.localeCompare(b.key));
  })();
  const current = list.find((w) => w.key === scope);
  const [folder, setFolder] = useState<string>();
  // A remote hub or a remote execution node has its folders on that machine: there is no
  // local system dialog for them, so the person types the path on that machine.
  const remote = useConnectionState()?.mode === "remote";
  const manualOnly = remote || isRemoteNode;
  const [pathEntry, setPathEntry] = useState(false);
  const [dirPickerOpen, setDirPickerOpen] = useState(false);
  const [manualPath, setManualPath] = useState("");
  const cwd = folder ?? current?.path;
  const [mode, setModeState] = useState<Mode>(() => load<Mode>(MODE_KEY, "chat", (v) => v === "chat" || v === "run"));
  const setMode = (m: Mode) => {
    if (!remoteSupportsWorkspaces && m === "run") return;
    setModeState(m);
    save(MODE_KEY, m);
  };
  useEffect(() => {
    if (!remoteSupportsWorkspaces && mode === "run") setModeState("chat");
  }, [remoteSupportsWorkspaces, mode]);
  // 文件 → 新建 Chat / 新建 Work while this page is open (menubar.tsx `startNew`).
  useEffect(() => {
    const onMode = (e: Event) => {
      const m = (e as CustomEvent<unknown>).detail;
      if (m === "chat" || m === "run") setModeState(m);
    };
    window.addEventListener("crossagents:mode", onMode);
    return () => window.removeEventListener("crossagents:mode", onMode);
  }, []);
  const [chatPick, setChatPick] = useState<Choice | undefined>(() => load(CHAT_MODEL_KEY, undefined, (v) => !!v && typeof v === "object"));
  // The reasoning effort picked in the composer, for a chat's agent or a run's lead.
  const [leadEffort, setEffortState] = useState(() =>
    homeEffortDraft(load<string | undefined>(EFFORT_KEY, undefined, (v) => typeof v === "string")),
  );
  const effortPick = leadEffort.value;
  const setEffort = (e: string) => {
    setEffortState(homeEffortDraft(e));
    save(EFFORT_KEY, e);
  };
  // Logins per vendor on the active execution node: with more than one, the model menus also say which login pays.
  const quota = useQuota();
  const nodeAccounts = (quota.data?.accounts ?? []).filter((a) =>
    isRemoteNode ? accountNodeId(a) === activeNodeId : !accountNodeId(a),
  );
  const catalogRefresh = useCatalogRefresh();
  const accountsLoaded = quota.data !== undefined;
  const pluginsDataReady = plugins.data !== undefined;
  const catalogDataReady = accountsLoaded && pluginsDataReady;
  // The unified readiness gate for every new model write (chat, Work lead/worker/reviewer,
  // `/model`, `@`). Both snapshots for this connection/node must be loaded without a read
  // failure and generations must agree; existing sessions do not wait on this gate.
  const gateSources = {
    plugins: plugins.data,
    ...(plugins.error ? { pluginsError: plugins.error } : {}),
    accounts: quota.data?.accounts,
    ...(quota.error ? { quotaError: quota.error } : {}),
    refresh: catalogRefresh,
    node: activeNodeId,
  };
  const liveCatalog = useRef(gateSources);
  liveCatalog.current = gateSources;
  const captureScope = () => captureSubmissionScope(activeNodeId, () => liveCatalog.current.node);
  const gateProblem = (
    plugin?: string,
    refresh: typeof catalogRefresh = catalogRefresh,
    sources: typeof gateSources = gateSources,
  ): string | undefined => selectionGateProblem({ ...sources, refresh }, plugin);
  const liveGate = (plugin?: string): string | undefined =>
    selectionGateProblem({ ...liveCatalog.current, refresh: currentCatalogRefresh() }, plugin);
  /** Post-await gate sources: global hub snapshots for the centre, latest render data remotely. */
  const freshGateSources = (): typeof gateSources => {
    const snap = liveCatalog.current.node ? liveCatalog.current : catalogResourceSnapshots();
    return {
      plugins: snap.plugins,
      ...(snap.pluginsError ? { pluginsError: snap.pluginsError } : {}),
      accounts: snap.accounts,
      ...(snap.quotaError ? { quotaError: snap.quotaError } : {}),
      refresh: currentCatalogRefresh(),
      node: liveCatalog.current.node,
    };
  };
  const accountsOf = (plugin: string) => nodeAccounts.filter((a) => a.account.provider === plugin);
  const pluginInfoOf = (name?: string) => (name ? plugins.data?.find((p) => p.name === name) : undefined);
  /**
   * One node/login-scoped catalog view. An explicit saved login is never silently replaced with
   * another one; a known empty list stays empty and never falls back to the plugin aggregate.
   */
  const catalogView = (plugin: PluginInfo | undefined, account?: string, agentName = ""): CatalogView | undefined =>
    plugin
      ? catalogForAgent(
          plugin,
          { name: agentName, plugin: plugin.name, node: activeNodeId },
          account,
          nodeAccounts,
          { accountsLoaded },
        )
      : undefined;
  const viewForChoice = (pluginName: string, account?: string): CatalogView | undefined =>
    catalogView(pluginInfoOf(pluginName), account);
  const validateChoice = (
    pluginName: string,
    account: string | undefined,
    model: string | null | undefined,
    effort: string | undefined,
  ): SelectionProblem | undefined =>
    catalogDataReady
      ? validateSelection(viewForChoice(pluginName, account), model, effort)
      : undefined;
  const validateAgent = (agent: Agent | undefined): SelectionProblem | undefined =>
    agent && catalogDataReady && agent.plugin !== "external"
      ? validateSelection(
          catalogForAgent(
            pluginInfoOf(agent.plugin),
            agent,
            accountOf(agent),
            nodeAccounts,
            { accountsLoaded },
          ),
          agent.model,
          effortOf(agent.config),
        )
      : undefined;
  /** First pickable model on this node, honouring each login's authoritative/known-empty set. */
  const firstOfferedChoice = (): Choice | undefined =>
    accountsLoaded ? firstOfferedModel(plugins.data ?? [], quota.data?.accounts ?? [], activeNodeId) : undefined;
  /** Every pickable node/login group as a flat list for exact/ambiguous `/model` queries. */
  const scopedGroups = (): ScopedCatalogGroup[] =>
    (plugins.data ?? []).flatMap((p) =>
      loginGroups(p, accountsOf(p.name), activeNodeId).map((group) => ({
        plugin: p.name,
        ...(group.login ? { account: group.login.id } : {}),
        view: group.view,
      })),
    );
  const resolveChoiceQuery = (query: string) => resolveScopedModelQuery(scopedGroups(), query);
  const accountLabel = (id?: string) => {
    const a = nodeAccounts.find((x) => x.account.id === id);
    return a ? a.account.label || a.account.id : undefined;
  };
  // Archived conversations are not picked again.
  const everyone = machineAgents;
  // In a workspace, offer only its agents (a run works in its planner's directory).
  const here = everyone.filter((a) => !cwd || wsKey(a.cwd) === wsKey(cwd));
  // What was typed last time this page was open: leaving it unmounts the composer, and a
  // half-written request with its screenshots should not go with it (lib/draft.ts).
  const kept = useRef(draft.read(DRAFT));
  const [request, setRequest] = useState(kept.current?.text ?? "");
  const liveRequest = useRef(request);
  liveRequest.current = request;
  const [title, setTitle] = useState(kept.current?.title ?? "");
  const [draftNote, setDraftNote] = useState<string>();
  const [picked, setPicked] = useState<Lead | undefined>(() => load<Lead | undefined>(LEAD_KEY, undefined, (v) => !!v && typeof v === "object"));
  const [modelChoices, setModelChoices] = useState<HomeModelChoices<PendingModelHit>>();
  const [worker, setWorker] = useState("");
  // 危险操作怎么处理, for the chat's agent or the run's default worker. Left alone it follows
  // whoever is chosen (a new chat or an auto-picked worker follows the run / default).
  const [chatPerm, setChatPerm] = useState<PermissionChoice>();
  const [workPerm, setWorkPerm] = useState<PermissionChoice>();
  const [workerReasoning, setWorkerReasoning] = useState<{ key: string; choice: ReasoningChoice }>();
  const [escalate, setEscalate] = useState("");
  const [reviewer, setReviewer] = useState<Reviewer>();
  const [continuation, setContinuation] = useState(false);
  const [continuationAttempts, setContinuationAttempts] = useState(3);
  const [continuationInterval, setContinuationInterval] = useState(60);
  const [maxParallel, setMaxParallel] = useState("");
  const [preset, setPresetState] = useState<Preset>(() => load<Preset>(PRESET_KEY, "manual", (v) => v === "manual" || v === "semi" || v === "full"));
  const [maxUsd, setMaxUsd] = useState("");
  const [maxMinutes, setMaxMinutes] = useState("");
  const [maxTokens, setMaxTokens] = useState("");
  const [options, setOptions] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // Screenshots and files for the first message: the chat's, or the run lead's kickoff. What
  // the agent takes is only known once it exists; the hub checks then and says why.
  const files = useHeld(setError);
  const sessionRefs = useSessionRefs(setError);
  const ref = useRef<HTMLTextAreaElement>(null);
  const liveTitle = useRef(title);
  liveTitle.current = title;
  const liveFiles = useRef<Held[]>(files.held);
  liveFiles.current = files.held;
  const liveRefs = useRef<HeldSessionRef[]>(sessionRefs.held);
  liveRefs.current = sessionRefs.held;
  /** The composer's live state, for snapshot-bound clearing after an async send/switch. */
  const captureCurrent = () => captureDraft(liveRequest.current, liveFiles.current, liveRefs.current);
  /** Applies a successful submit to what is still in the composer, removing only sent pieces. */
  const applyRetained = (retained: RetainedDraft<Held, HeldSessionRef>) => {
    liveRequest.current = retained.text;
    liveFiles.current = retained.files;
    liveRefs.current = retained.refs;
    setRequest(retained.text);
    if (retained.removedFileKeys.length) files.removeMany(retained.removedFileKeys);
    if (retained.removedRefs.length) sessionRefs.removeMany(retained.removedRefs);
    setDraftNote(undefined);
    if (!retained.text.trim() && retained.files.length === 0) draft.forget(DRAFT);
    else draft.write(DRAFT, { text: retained.text, title: liveTitle.current, held: retained.files });
  };
  const finishSent = (snapshot: DraftSnapshot<Held, HeldSessionRef>) =>
    applyRetained(retainSubmittedDraft(snapshot, captureCurrent()));

  // The files come back once, after `useHeld` exists; the text was restored above.
  useEffect(() => {
    if (kept.current?.held.length) files.restore(kept.current.held);
    kept.current = undefined;
  }, []);

  // Kept as you type, a moment after you stop. Images can be too big for the browser's
  // storage: then the text is kept alone and the composer says so rather than losing it
  // silently.
  useEffect(() => {
    const timer = setTimeout(() => {
      const out = draft.write(DRAFT, { text: request, title, held: files.held });
      setDraftNote(!out.kept && files.held.length ? t("draft.notKept") : out.dropped ? t("draft.filesTooBig", { n: out.dropped }) : undefined);
    }, 400);
    return () => clearTimeout(timer);
  }, [request, title, files.held]);

  // The delegation level carries over, 全托管 included (docs/tasks/W1.md §7).
  const setPreset = (p: Preset) => {
    setPresetState(p);
    save(PRESET_KEY, p);
  };
  const choose = (lead: Lead) => {
    setSessionId(undefined);
    setImportPick(undefined);
    setPicked(lead);
    save(LEAD_KEY, lead);
    setWorkerReasoning(undefined);
  };
  /** Binds candidate hits to the connection/node/login/catalog generation that produced them. */
  const bindModelCandidates = (hits: readonly ScopedModelHit[]): PendingModelHit[] =>
    hits.map((hit) => ({
      ...hit,
      scope: modelCandidateScope(viewForChoice(hit.plugin, hit.account)),
    }));
  /** Confirms a `/model` choice: only this confirmed real ID is remembered and submitted. */
  const commitChatChoice = (choice: Choice, candidate?: PendingModelHit, source?: string) => {
    if (source !== undefined && liveRequest.current !== source) {
      // The draft changed after these candidates were produced: never act on the old choice.
      setModelChoices(undefined);
      setError("草稿已修改，原模型候选已失效，请重新输入并选择模型。");
      return;
    }
    const blocked = gateProblem(choice.plugin, currentCatalogRefresh());
    if (blocked) {
      setError(blocked);
      return;
    }
    const currentView = viewForChoice(choice.plugin, choice.account);
    const problem = candidate
      ? validateModelCandidate(
          {
            plugin: candidate.plugin,
            ...(candidate.account ? { account: candidate.account } : {}),
            model: candidate.model.id,
            scope: candidate.scope,
          },
          currentView,
        )
      : validateSelection(currentView, choice.model, undefined);
    if (problem) {
      // Keep the previous saved choice and the draft untouched until the person reselects.
      setError(problem.reason);
      return;
    }
    rememberConfirmedModel(currentView, choice.model);
    setChatPick(choice);
    save(CHAT_MODEL_KEY, choice);
    setRequest("");
    setModelChoices(undefined);
  };
  /** A candidate click: `/model` saves the confirmed choice; `@` sends with it immediately. */
  const chooseModelCandidate = async (hit: PendingModelHit) => {
    if (!modelChoices) {
      setError("模型候选已失效，请重新输入并确认要使用的模型。");
      return;
    }
    const choice: Choice = {
      plugin: hit.plugin,
      model: hit.model.id,
      ...(hit.account ? { account: hit.account } : {}),
    };
    if (modelChoices.leading) {
      const current = captureScope();
      const currentView = viewForChoice(choice.plugin, choice.account);
      const choiceEffort = choice.plugin === chatModel?.plugin ? effort : undefined;
      const snapshot = captureCurrent();
      let createdAgent: Agent | undefined;
      // Confirmation binds the candidate to the exact draft that opened it; editing the draft
      // or a failed create (including 409) keeps the draft and asks the person to reselect.
      const outcome = await runHomeLeadingCandidate({
        choices: modelChoices,
        draft: liveRequest.current,
        hit,
        gateProblem: liveGate(choice.plugin),
        currentView,
        ...(choiceEffort !== undefined ? { effort: choiceEffort } : {}),
        snapshot,
        readCurrent: captureCurrent,
        create: async (confirmed, text) => {
          const result = await createNewChat(confirmed, text, snapshot);
          if (result.ok) createdAgent = result.agent;
          return result;
        },
      });
      if (!current()) return setError(submissionScopeChanged);
      if (outcome.outcome !== "sent") {
        if (outcome.error) setError(outcome.error);
        return;
      }
      if (outcome.retained) applyRetained(outcome.retained);
      setModelChoices(undefined);
      if (createdAgent) {
        if (onStarted) onStarted({ kind: "session", id: createdAgent.id });
        else navigate("s", createdAgent.id);
      }
      return;
    }
    commitChatChoice(choice, hit, modelChoices.source);
  };

  const planners = here.filter((a) => a.role === "planner");
  const offered = accountsLoaded
    ? (plugins.data ?? []).filter((p) =>
        loginGroups(p, accountsOf(p.name), activeNodeId).some((group) =>
          !!group.view && !group.view.stale && !group.view.loginMissing && group.view.models.length > 0))
    : [];

  // The workspace whose sessions are offered: the picked one, or — for Work — the directory
  // the first planner works in, since a run starts there without picking a workspace chip.
  const baseLeadAgent = picked?.kind === "agent" ? planners.find((a) => a.name === picked.name) : planners[0];
  const sessionRepo = cwd ?? (mode === "run" && picked?.kind !== "model" ? baseLeadAgent?.cwd : undefined);
  // A chat with no workspace carries on one of the standalone chats, each in its own directory.
  const chatsOnly = !sessionRepo && mode === "chat";
  const sessions = useHubData(
    () =>
      sessionRepo || chatsOnly
        ? api.sessionCandidates(sessionRepo).then((r) => r.sessions)
        : Promise.resolve([] as SessionCandidate[]),
    [sessionRepo, chatsOnly],
    (e) => e.type.startsWith("agent.") || e.type === "run.status_changed" || e.type === "task.handed_off",
  );
  const [importAllDirs, setImportAllDirs] = useState(false);
  const [importShowAll, setImportShowAll] = useState(false);
  const [chatWorktree, setChatWorktree] = useState(false);
  const [modelOpenSignal, setModelOpenSignal] = useState(0);
  const favorites = useModelFavorites();
  const importable = useHubData(
    () =>
      isRemoteNode
        ? Promise.resolve([] as ImportableSession[])
        : api.importableSessions(importAllDirs ? undefined : sessionRepo).then((r) => r.candidates.filter((c) => !c.existing_agent_id)),
    [sessionRepo, importAllDirs, isRemoteNode],
    (e) => e.type === "agent.created" || e.type === "agent.removed",
  );
  useEffect(() => {
    const onShortcut = (e: globalThis.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "m") {
        e.preventDefault();
        setModelOpenSignal((n) => n + 1);
      }
    };
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, []);
  // The session picked to carry this start; absent: a new one, as before.
  const [sessionId, setSessionId] = useState<string>();
  const [importPick, setImportPick] = useState<ImportableSession>();
  useEffect(() => {
    setSessionId(undefined);
    setImportPick(undefined);
  }, [sessionRepo, chatsOnly]);
  useEffect(() => {
    if (sessionId && sessions.data && !sessions.data.some((s) => s.agent.id === sessionId)) setSessionId(undefined);
  }, [sessions.data, sessionId]);
  useEffect(() => {
    if (importPick && importable.data && !importable.data.some((c) => c.session_id === importPick.session_id)) setImportPick(undefined);
  }, [importable.data, importPick]);
  const chosenSession = sessionId ? sessions.data?.find((s) => s.agent.id === sessionId) : undefined;
  const chosenImport = importPick ? importable.data?.find((c) => c.session_id === importPick.session_id) : undefined;
  // The permission pick follows whoever carries this start: another session or worker means
  // its own setting, until the person picks one here.
  useEffect(() => setChatPerm(undefined), [chosenSession?.agent.id, chosenImport?.session_id]);
  const sessionUse = chosenSession ? usabilityOf(chosenSession) : undefined;
  const chosenSessionProblem = validateAgent(chosenSession?.agent);
  // A picked session decides who leads; otherwise the remembered pick when it still exists
  // here, else the first planner, else the first model.
  const allAccounts = nodeAccounts;
  /** Fill only a legacy choice with no explicit login; a saved login is never swapped. */
  const savedChoice = (choice: Choice): Choice =>
    choice.account ? choice : resolveChoiceAccount(choice, allAccounts);
  const savedChoiceProblem = (choice: Choice, effort?: string): SelectionProblem | undefined => {
    if (!catalogDataReady) return undefined;
    const plugin = pluginInfoOf(choice.plugin);
    if (!plugin) {
      return {
        code: "missing-model",
        reason: `模型「${choice.model}」所属的厂商「${choice.plugin}」已不可用，请重新选择模型。`,
        model: choice.model,
      };
    }
    const resolved = savedChoice(choice);
    if (choice.account) {
      const view = catalogView(plugin, choice.account);
      if (view?.loginMissing) {
        return {
          code: "missing-login",
          reason: view.problem ?? `已保存的登录「${choice.account}」已不可用，请重新选择账号和模型。`,
          model: choice.model,
        };
      }
      return validateSelection(view, choice.model, effort);
    }
    return validateSelection(viewForChoice(choice.plugin, resolved.account), choice.model, effort);
  };
  const savedLeadModel = picked?.kind === "model" ? picked : undefined;
  const savedLeadChoice = savedLeadModel ? savedChoice(savedLeadModel) : undefined;
  const savedLeadProblem = savedLeadModel ? savedChoiceProblem(savedLeadModel, effortPick) : undefined;
  const lead: Lead | undefined = chosenSession
    ? { kind: "agent", name: chosenSession.agent.name }
    : picked?.kind === "agent" && planners.some((a) => a.name === picked.name)
      ? picked
      : savedLeadChoice
        ? { kind: "model", ...savedLeadChoice }
        : planners[0]
          ? { kind: "agent", name: planners[0].name }
          : (() => {
              const first = firstOfferedChoice();
              return first ? { kind: "model" as const, ...first } : undefined;
            })();
  const leadAgent = chosenSession?.agent ?? (lead?.kind === "agent" ? planners.find((a) => a.name === lead.name) : undefined);
  const leadPlugin = chosenImport ? chosenImport.plugin : leadAgent?.plugin ?? (lead?.kind === "model" ? lead.plugin : undefined);
  const leadModel = chosenImport ? chosenImport.model ?? "" : leadAgent?.model ?? (lead?.kind === "model" ? lead.model : undefined);
  const where = leadAgent?.cwd ?? cwd ?? (chosenImport?.cwd || undefined);

  // A session that leads must not also be the default worker. Any other may work or review:
  // a role says how a session was made, not what it may do (docs/AGENT-WORKSPACE.md §2.1).
  const team = here.filter((a) => a.id !== chosenSession?.agent.id && a.id !== leadAgent?.id && (!where || wsKey(a.cwd) === wsKey(where)));
  const workers = team;
  const reviewerModels = mode === "run"
    ? reviewCatalog(plugins.data ?? [], nodeAccounts, {
        node: activeNodeId,
        vendorError: (plugin) => vendorCatalogBlockReason(plugin.name, plugin.model_revision, catalogRefresh),
      })
    : [];
  const reviewerSession = reviewer?.kind === "session" ? team.find((a) => a.id === reviewer.id) : undefined;
  const reviewerModel = reviewEntry(reviewerModels, reviewer);
  const reviewerProblem = mode === "run" ? reviewProblem(reviewerModels, reviewer) : undefined;
  const reviewerValid =
    !reviewer ||
    !!reviewerSession ||
    (!!reviewerModel && !reviewerModel.blocked && !reviewerProblem);
  useEffect(() => setReviewer(undefined), [activeNodeId, where]);
  // 自动 (none picked) is a worker on the lead's login and the cheaper sibling of its model, not whoever worked last.
  const chosenWorker = worker ? workers.find((a) => a.name === worker) : undefined;
  // A chat needs only a model: the remembered one if the hub still offers it, else the first.
  const chatSavedResolved = chatPick ? savedChoice(chatPick) : undefined;
  const defaultChatChoice = firstOfferedChoice();
  const chatProblem: SelectionProblem | undefined = chatPick
    ? savedChoiceProblem(chatPick, effortPick)
    : defaultChatChoice
      ? validateChoice(defaultChatChoice.plugin, defaultChatChoice.account, defaultChatChoice.model, effortPick)
      : undefined;
  const chatModel: Choice | undefined = chatPick
    ? chatProblem
      ? undefined
      : chatSavedResolved
    : defaultChatChoice;
  const chatDisplayChoice: Choice | undefined = chatModel ?? (chatPick ? { ...chatSavedResolved! } : undefined);
  // Reasoning levels of the vendor and model picked: the chat's model, or the run's lead.
  // Variant-encoded models (Cursor / Antigravity) list their offered sibling variants in the
  // same model-menu footer as native effort flags, keeping the composer bar to one model chip.
  const activeChoice: Choice | undefined = mode === "chat"
    ? chatDisplayChoice
    : lead?.kind === "model"
      ? lead
      : leadAgent?.model
        ? { plugin: leadAgent.plugin, model: leadAgent.model, account: accountOf(leadAgent) }
        : undefined;
  const effortPlugin = pluginInfoOf(mode === "chat" ? chatDisplayChoice?.plugin : leadPlugin);
  const effortModel = mode === "chat" ? chatDisplayChoice?.model : leadModel;
  const effortWanted = !leadEffort.explicit && mode === "run" && leadAgent ? effortOf(leadAgent.config) ?? "" : effortPick;
  const effortCatalog = activeChoice
    ? viewForChoice(activeChoice.plugin, activeChoice.account)
    : effortPlugin
      ? catalogView(effortPlugin, undefined)
      : undefined;
  const reasoningPool = effortCatalog ? effortCatalog.models.map((model) => model.id) : [];
  const effortModelValid = !effortModel || !!findModel(effortCatalog, effortModel);
  const modelReasoning = modelReasoningOf(
    chosenSession || chosenImport
      ? undefined
      : effortModelValid
        ? effortCatalog?.reasoning ?? effortPlugin
        : undefined,
    reasoningPool,
    effortModel,
    effortWanted,
  );
  const effortOn = modelReasoning.kind === "effort" ? modelReasoning.activeEffort : "";
  const effort = effortOn || undefined;
  const reasoningTag = modelReasoning.tag;
  // A pending effort for an existing planner (not a picked session) is only written when it
  // differs from the planner's saved effort; validate the value about to be written rather
  // than the saved one. An existing/imported session keeps its binding.
  const leadAgentEffortWrite =
    !chosenSession && !chosenImport && lead?.kind === "agent"
      ? leadEffortWrite(leadAgent, leadEffort)
      : undefined;
  const leadProblem: SelectionProblem | undefined = chosenSession || chosenImport
    ? undefined
    : leadAgent
      ? leadAgentEffortWrite?.writes
        ? validateSelection(
            catalogForAgent(
              pluginInfoOf(leadAgent.plugin),
              leadAgent,
              accountOf(leadAgent),
              nodeAccounts,
              { accountsLoaded },
            ),
            leadAgent.model,
            leadAgentEffortWrite.wanted,
          )
        : validateAgent(leadAgent)
      : lead?.kind === "model"
        ? savedLeadModel
          ? savedLeadProblem
          : validateChoice(lead.plugin, lead.account, lead.model, effortPick)
        : undefined;
  const activeProblem: SelectionProblem | undefined =
    mode === "chat"
      ? chosenSession || chosenImport
        ? undefined
        : chatProblem
      : leadProblem;
  const workerPlugin = pluginInfoOf(chosenWorker?.plugin ?? leadPlugin);
  const workerAccount =
    chosenWorker
      ? accountOf(chosenWorker)
      : chosenImport
        ? chosenImport.account
        : lead?.kind === "model"
          ? lead.account
          : leadAgent
            ? accountOf(leadAgent)
            : undefined;
  const workerCatalog = catalogView(workerPlugin, workerAccount);
  const workerModel = chosenWorker?.model ?? workerModelFor(workerCatalog?.models.map((model) => model.id) ?? [], leadModel ?? "");
  const workerKey = workerScopeKey({
    node: activeNodeId,
    workspace: where ?? "",
    session: chosenSession?.agent.id ?? chosenImport?.session_id,
    workerId: chosenWorker?.id,
    plugin: workerPlugin?.name,
    account: workerAccount,
    leadKind: lead?.kind,
    leadId: lead?.kind === "model" ? `${lead.plugin}:${lead.account ?? ""}` : leadAgent?.id,
  });
  const workerOverride = retainedWorkerChoice(workerReasoning, workerKey);
  const workerSetting = workerOverride ?? { model: workerModel, effort: chosenWorker ? effortOf(chosenWorker.config) ?? "" : "" };
  useEffect(() => setWorkerReasoning(undefined), [workerKey]);
  // An imported session leads as its existing binding; the worker derived from it is still a
  // new executor and must pass the current login/catalog checks (again after the async import).
  const importedWorkerProblem: SelectionProblem | undefined =
    mode !== "run" || !chosenImport || !catalogDataReady
      ? undefined
      : importedWorkerSelectionProblem({
          lead: chosenImport,
          plugins: plugins.data ?? [],
          accounts: nodeAccounts,
          node: activeNodeId,
          chosenWorker,
          workerOverride,
        });
  const workerProblem: SelectionProblem | undefined =
    mode !== "run" || !catalogDataReady
      ? undefined
      : chosenImport
        ? importedWorkerProblem
        : !workerPlugin
          ? undefined
          : chosenWorker && !workerOverride
            ? validateAgent(chosenWorker)
            : !workerSetting.model
              ? { code: "empty-catalog", reason: "默认执行会话没有可用的模型，请在选项里重新选择执行者或模型。" }
              : validateSelection(workerCatalog, workerSetting.model, workerSetting.effort);
  const workerReasoningPlugin = workerCatalog?.reasoning ?? workerPlugin;
  const modelAt = (plugin?: string, account?: string, model?: string | null): CatalogModel | undefined =>
    plugin && model ? findModel(viewForChoice(plugin, account), model) : undefined;
  const leadingChat =
    mode === "chat" && !chosenSession && !chosenImport && request.trim()
      ? resolveLeadingModel(request.trim())
      : undefined;
  const leadingChatChoice: Choice | undefined =
    leadingChat?.resolution.kind === "exact"
      ? {
          plugin: leadingChat.resolution.plugin,
          model: leadingChat.resolution.model.id,
          ...(leadingChat.resolution.account ? { account: leadingChat.resolution.account } : {}),
        }
      : undefined;
  const leadingChatPending = leadingChat?.resolution.kind === "choose";
  const chatFinalChoice: Choice | undefined = leadingChatChoice ?? (
    chosenSession
      ? { plugin: chosenSession.agent.plugin, model: chosenSession.agent.model ?? "", account: accountOf(chosenSession.agent) }
      : chosenImport
        ? { plugin: chosenImport.plugin, model: chosenImport.model ?? "", account: chosenImport.account }
        : chatModel
  );
  const workLeadChoice: Choice | undefined = chosenSession
    ? { plugin: chosenSession.agent.plugin, model: chosenSession.agent.model ?? "", account: accountOf(chosenSession.agent) }
    : chosenImport
      ? { plugin: chosenImport.plugin, model: chosenImport.model ?? "", account: chosenImport.account }
      : lead?.kind === "model"
        ? { plugin: lead.plugin, model: lead.model, account: lead.account }
        : leadAgent
          ? { plugin: leadAgent.plugin, model: leadAgent.model ?? "", account: accountOf(leadAgent) }
          : undefined;
  const attachmentChoice = mode === "chat" ? chatFinalChoice : workLeadChoice;
  const attachmentModel = attachmentChoice
    ? modelAt(attachmentChoice.plugin, attachmentChoice.account, attachmentChoice.model)
    : undefined;
  const attachmentPlugin = attachmentChoice ? pluginInfoOf(attachmentChoice.plugin) : undefined;
  // Continuing a selected session keeps the capability bound to that session; only a new
  // session or an explicit switch follows the current catalog's model image limit.
  const sessionImage = chosenSession ? boundModelImage(chosenSession.agent.config) : undefined;
  const attachmentImageLimited =
    !leadingChatPending &&
    (chosenSession
      ? sessionImage === false || attachmentPlugin?.capabilities?.attachments?.image === false
      : attachmentModel?.image === false ||
        attachmentPlugin?.capabilities?.attachments?.image === false);
  const attachmentProblem = attachmentImageLimited
    ? imageRestriction(files.held, {
        id: attachmentModel?.id ?? attachmentChoice?.model,
        name: attachmentModel?.name ?? attachmentChoice?.model,
        image: false,
      })
    : undefined;
  // Vendors whose models a new chat or Work would create or switch to right now. A failed
  // background re-read blocks only that vendor's new selections, never another vendor.
  const startVendorPlugins = (): string[] => {
    if (mode === "run") {
      return workVendorPlugins({
        ...(chosenImport ? { importedPlugin: chosenImport.plugin } : {}),
        ...(lead?.kind === "model" ? { leadModelPlugin: lead.plugin } : {}),
        ...(leadAgentEffortWrite?.writes && leadAgent ? { plannerWritePlugin: leadAgent.plugin } : {}),
        workerTemplateChosen: !!chosenWorker,
        ...(workerPlugin?.name ? { workerPlugin: workerPlugin.name } : {}),
        workerOverride: !!workerOverride,
        ...(reviewer?.kind === "model" ? { reviewerModelPlugin: reviewer.plugin } : {}),
      });
    }
    const names: (string | undefined)[] = [];
    if (!chosenSession && !chosenImport) {
      names.push(leadingChatChoice?.plugin ?? chatModel?.plugin ?? chatDisplayChoice?.plugin);
    }
    return [...new Set(names.filter((name): name is string => !!name))];
  };
  const startVendorBlock = (state = currentCatalogRefresh()): string | undefined => {
    for (const name of startVendorPlugins()) {
      const reason = vendorCatalogBlockReason(name, pluginInfoOf(name)?.model_revision, state);
      if (reason) return reason;
    }
    return undefined;
  };
  const vendorStartBlock = startVendorBlock(catalogRefresh);
  // New selections (new chat, Work lead/worker/reviewer, `/model`) wait for the current
  // connection/node's plugin + quota snapshots and matching generations; continuing an
  // existing chat keeps working from its bound session.
  const requiresCatalogGate = mode === "chat" ? !chosenSession && !chosenImport : true;
  const startGate = requiresCatalogGate
    ? (() => {
        const generic = gateProblem(undefined, catalogRefresh);
        if (generic) return { reason: generic };
        for (const name of startVendorPlugins()) {
          const reason = gateProblem(name, catalogRefresh);
          if (reason) return { reason, plugin: name };
        }
        return undefined;
      })()
    : undefined;
  const globalStartBlocked = requiresCatalogGate && catalogRefresh.blocked;
  const catalogStartBlocked = globalStartBlocked || !!startGate;
  const catalogStartReason = globalStartBlocked
    ? catalogRefreshBlockReason(catalogRefresh)
    : startGate?.reason;
  const ready =
    !busy &&
    !catalogStartBlocked &&
    !activeProblem &&
    !workerProblem &&
    reviewerValid &&
    !attachmentProblem &&
    (mode === "chat" && (chosenImport || sessionRefs.held.length > 0) ? true : !!request.trim()) &&
    (mode === "chat" ? !!chosenSession || !!chosenImport || !!chatModel : (!!lead || !!chosenImport) && !!where) &&
    (!sessionUse || sessionUse.selectable);
  // The choice in force: the person's pick, else the chosen agent's own (a new agent follows).
  const chatPermission: PermissionChoice = chatPerm !== undefined ? chatPerm : chosenSession ? permissionOf(chosenSession.agent) : null;
  const workerPermission: PermissionChoice = workPerm !== undefined ? workPerm : chosenWorker ? permissionOf(chosenWorker) : null;
  /** Another worker means its own permission, not the one picked for the last one. */
  const chooseWorker = (name: string) => {
    setWorker(name);
    setWorkPerm(undefined);
  };

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
  }, [request]);

  /**
   * A message starting with `@<model>` is a chat on that model, the name taken off the
   * message: "@demo-a 你好" talks to Demo A, it does not ask another model to recruit it.
   * Only a unique exact real ID runs immediately (compatibility with ordinary vendor IDs).
   * Display names, aliases, variant bases and IDs offered by several logins open the candidate
   * list and wait for the person to pick an exact login and real model ID.
   */
  function resolveLeadingModel(
    text: string,
  ): { resolution: ScopedModelQuery; token: string; rest: string } | undefined {
    const m = /^@(\S+)\s*/.exec(text);
    if (!m) return undefined;
    const token = m[1];
    const rest = text.slice(m[0].length).trim();
    // Prefer the login picked in the composer when it is the same vendor.
    const order = [...(plugins.data ?? [])].sort((a, b) =>
      Number(b.name === chatDisplayChoice?.plugin) - Number(a.name === chatDisplayChoice?.plugin));
    const variantPlugins = new Set(order.filter((p) => usesVariantReasoning(p)).map((p) => p.name));
    const groups: ScopedCatalogGroup[] = order.flatMap((p) => {
      const logins = loginGroups(p, accountsOf(p.name), activeNodeId);
      const sorted = [...logins].sort((a, b) =>
        Number(b.login?.id === chatDisplayChoice?.account) - Number(a.login?.id === chatDisplayChoice?.account));
      return sorted.map((group) => ({
        plugin: p.name,
        ...(group.login ? { account: group.login.id } : {}),
        view: group.view,
      }));
    });
    const resolution = resolveMentionModelQuery(groups, token, (group, model) =>
      variantPlugins.has(group.plugin) && cursorMode(model.id).base.toLowerCase() === token.toLowerCase());
    return { resolution, token, rest };
  }

  /** The hub's words, shown as they are. A 409 means the snapshot moved (a session got held):
   * re-read the candidates so the person can pick another one or start fresh. Never clears a
   * saved model/choice; a 409 keeps the original selection and asks to reselect. */
  function fail(err: unknown): string {
    const status = err instanceof ApiError ? err.status : undefined;
    const message = selectionActionError(errorText(err), status);
    setError(message);
    if (status === 409) {
      sessions.reload();
      requestCatalogRefresh();
    }
    return message;
  }

  /** Creates a new chat agent on the confirmed choice and queues its first message. */
  async function createNewChat(
    choice: Choice,
    text: string,
    snapshot: DraftSnapshot<Held, HeldSessionRef>,
  ): Promise<{ ok: true; agent: Agent } | { ok: false; error?: string }> {
    if (busy) return { ok: false };
    const inScope = captureScope();
    if (!inScope()) return { ok: false, error: submissionScopeChanged };
    const current = freshGateSources();
    const blocked = selectionGateProblem(current, choice.plugin);
    if (blocked) {
      setError(blocked);
      return { ok: false, error: blocked };
    }
    const choiceEffort = choice.plugin === chatModel?.plugin ? effort : undefined;
    const plugin = (current.plugins ?? []).find((p) => p.name === choice.plugin);
    const accounts = (current.accounts ?? []).filter((a) =>
      isRemoteNode ? accountNodeId(a) === activeNodeId : !accountNodeId(a),
    );
    const currentView = catalogForAgent(
      plugin,
      { name: "", plugin: choice.plugin, node: activeNodeId },
      choice.account,
      accounts,
      { accountsLoaded: current.accounts !== undefined },
    );
    const selectionProblem = validateSelection(currentView, choice.model, choiceEffort);
    if (selectionProblem) {
      setError(`${selectionProblem.reason} 请重新选择模型。`);
      return { ok: false, error: `${selectionProblem.reason} 请重新选择模型。` };
    }
    const chosenMeta = findModel(currentView, choice.model);
    const chosenInfo = plugin;
    const limited =
      chosenMeta?.image === false ||
      chosenInfo?.capabilities?.attachments?.image === false;
    const restricted = limited
      ? imageRestriction(snapshot.files, {
          id: chosenMeta?.id ?? choice.model,
          name: chosenMeta?.name ?? choice.model,
          image: false,
        })
      : undefined;
    if (restricted) {
      setError(restricted);
      return { ok: false, error: restricted };
    }
    setBusy(true);
    setError(undefined);
    try {
      const body = newChatRequest(choice, text, cwd ?? "", choiceEffort);
      const agent = await api.createAgent({
        ...body,
        config: configWithPermission(body.config, chatPermission),
        ...(remoteSupportsWorkspaces && chatWorktree && cwd ? { worktree: true } : {}),
        ...(isRemoteNode ? { node: activeRemote.id } : {}),
      });
      if (!inScope()) return { ok: false, error: submissionScopeChanged };
      // Into the conversation at once; the message shows there while the agent starts.
      void sendMessage(agent.id, text, {
        attachments: snapshot.files.map(({ name, mime, data }) => ({ name, mime, data })),
        sessionRefs: [...snapshot.refs],
      }).catch(() => {});
      return { ok: true, agent };
    } catch (err) {
      const error = inScope() ? fail(err) : submissionScopeChanged;
      return { ok: false, error };
    } finally {
      setBusy(false);
    }
  }

  /** A chat is a new agent (named by the hub, the conversation titled by the message) and its
   * first message, or a message to a session that already exists. */
  async function startChat() {
    if (busy) return;
    const current = captureScope();
    if (!current()) return setError(submissionScopeChanged);
    if (attachmentProblem) {
      setError(attachmentProblem);
      return;
    }
    if (!ready) return;
    setBusy(true);
    setError(undefined);
    try {
      const snapshot = captureCurrent();
      const typed = liveRequest.current.trim();
      // `/model <query>` switches the chat model right from the composer without sending a turn.
      const slashModel = /^\/model(?:\s+(.*))?$/i.exec(typed);
      if (slashModel) {
        const q = (slashModel[1] ?? "").trim();
        if (!q) {
          setRequest("");
          setModelOpenSignal((n) => n + 1);
          return;
        }
        const blocked = gateProblem(undefined, currentCatalogRefresh());
        if (blocked) {
          setError(blocked);
          return;
        }
        const resolution = resolveChoiceQuery(q);
        if (resolution.kind === "none") {
          setError(`找不到匹配「${q}」的模型`);
          return;
        }
        if (resolution.kind === "choose") {
          // Fuzzy or shared match: show candidates bound to this draft, do not save or switch
          // until the person confirms one of the listed real IDs.
          setModelChoices({ query: q, hits: bindModelCandidates(resolution.hits), source: request });
          return;
        }
        commitChatChoice(
          {
            plugin: resolution.plugin,
            model: resolution.model.id,
            ...(resolution.account ? { account: resolution.account } : {}),
          },
          undefined,
          request,
        );
        return;
      }
      // An existing session keeps its own model and login: just carry the conversation on.
      // Its permission is the person's to change here too; set it before the message lands.
      if (chosenSession) {
        if (chatPermission !== permissionOf(chosenSession.agent)) await applyPermission(chosenSession.agent, chatPermission);
        if (!current()) return setError(submissionScopeChanged);
        await api.chat(
          chosenSession.agent.id,
          chatBody(
            typed,
            chosenSession,
            snapshot.files.map(({ name, mime, data }) => ({ name, mime, data })),
            snapshot.refs.map((r) => ({ agent: r.agentId, mode: r.mode })),
          ),
        );
        if (!current()) return setError(submissionScopeChanged);
        finishSent(snapshot);
        if (onStarted) onStarted({ kind: "session", id: chosenSession.agent.id });
        else navigate("s", chosenSession.agent.id);
        return;
      }
      if (chosenImport) {
        const agent = await api.importSession({
          plugin: chosenImport.plugin,
          session_id: chosenImport.session_id,
          cwd: cwd ?? (chosenImport.cwd || undefined),
          account: chosenImport.account,
          permission: chatPermission ?? undefined,
        });
        if (!current()) return setError(submissionScopeChanged);
        if (typed || snapshot.files.length > 0 || snapshot.refs.length > 0) {
          void sendMessage(agent.id, typed, {
            attachments: snapshot.files.map(({ name, mime, data }) => ({ name, mime, data })),
            sessionRefs: [...snapshot.refs],
          }).catch(() => {});
        }
        setImportPick(undefined);
        finishSent(snapshot);
        if (onStarted) onStarted({ kind: "session", id: agent.id });
        else navigate("s", agent.id);
        return;
      }
      if (!chatModel) return;
      const leading = resolveLeadingModel(typed);
      if (leading?.resolution.kind === "choose") {
        // Alias, display name, shared description or multiple logins: never guess. Show the
        // confirmed candidates and wait for the person to pick an exact login and real ID.
        setModelChoices({
          query: `@${leading.token}`,
          hits: bindModelCandidates(leading.resolution.hits),
          source: request,
          leading: { rest: leading.rest },
        });
        return;
      }
      const lead =
        leading?.resolution.kind === "exact"
          ? {
              choice: {
                plugin: leading.resolution.plugin,
                model: leading.resolution.model.id,
                ...(leading.resolution.account ? { account: leading.resolution.account } : {}),
              } as Choice,
              rest: leading.rest,
            }
          : undefined;
      const choice = lead?.choice ?? chatModel;
      if (lead) {
        const leadGate = gateProblem(lead.choice.plugin, currentCatalogRefresh());
        if (leadGate) {
          setError(leadGate);
          return;
        }
        const leadChoiceProblem = validateChoice(
          lead.choice.plugin,
          lead.choice.account,
          lead.choice.model,
          lead.choice.plugin === chatModel.plugin ? effort : undefined,
        );
        if (leadChoiceProblem) {
          setError(`${leadChoiceProblem.reason} 请重新选择模型或推理档位。`);
          return;
        }
      }
      const created = await createNewChat(choice, lead?.rest || typed, snapshot);
      if (!current()) return setError(submissionScopeChanged);
      if (!created.ok) {
        if (created.error) setError(created.error);
        return;
      }
      finishSent(snapshot);
      if (onStarted) onStarted({ kind: "session", id: created.agent.id });
      else navigate("s", created.agent.id);
    } catch (err) {
      if (!current()) return setError(submissionScopeChanged);
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (mode === "chat") return startChat();
    const current = captureScope();
    if (!current()) return setError(submissionScopeChanged);
    if (attachmentProblem) {
      setError(attachmentProblem);
      return;
    }
    if (!where || (!lead && !chosenImport)) return;
    // New selections wait for the current connection/node's plugin, quota and source state
    // and matching generations — checked again below after an async import returns.
    const preSources = freshGateSources();
    const preflight = workSubmitPreflight({
      sources: preSources,
      plugins: startVendorPlugins(),
      ...(chosenImport
        ? { importedLead: { plugin: chosenImport.plugin, model: chosenImport.model, account: chosenImport.account } }
        : {}),
      ...(chosenWorker ? { chosenWorker } : {}),
      ...(workerOverride ? { workerOverride } : {}),
      node: activeNodeId,
    });
    if (!preflight.ok) {
      setError(preflight.error ?? "模型目录尚未就绪，请稍后重试。");
      return;
    }
    if (!ready) return;
    if (reviewerProblem || (reviewer && !reviewerSession && (!reviewerModel || reviewerModel.blocked))) {
      setError(`${reviewerProblem?.reason ?? "默认审核人已不可用"} 请在「选项」中重新选择模型或会话。`);
      return;
    }
    if (activeProblem) {
      setError(`${(activeProblem as SelectionProblem).reason} 请先重新选择模型。`);
      return;
    }
    if (workerProblem) {
      setError(`${(workerProblem as SelectionProblem).reason} 请在「选项」中重新选择执行者或模型。`);
      return;
    }
    const snapshot = captureCurrent();
    setBusy(true);
    setError(undefined);
    try {
      const leadInput: SubmitLead | undefined = chosenImport
        ? {
            kind: "imported",
            plugin: chosenImport.plugin,
            import: () =>
              api.importSession({
                plugin: chosenImport.plugin,
                session_id: chosenImport.session_id,
                cwd: where,
                account: chosenImport.account,
              }),
          }
        : chosenSession
          ? { kind: "session", agent: chosenSession.agent }
          : leadAgent
            ? { kind: "existing", agent: leadAgent, effort: leadEffort }
            : lead?.kind === "model"
              ? {
                  kind: "model",
                  choice: {
                    plugin: lead.plugin,
                    model: lead.model,
                    ...(lead.account ? { account: lead.account } : {}),
                  },
                  ...(effort ? { effort } : {}),
                }
              : undefined;
      if (!leadInput) return;
      const reviewerInput: SubmitReviewer | undefined =
        reviewer?.kind === "model"
          ? {
              kind: "model",
              choice: {
                plugin: reviewer.plugin,
                model: reviewer.model,
                ...(reviewer.account ? { account: reviewer.account } : {}),
              },
              ...(reviewer.effort !== undefined ? { effort: reviewer.effort } : {}),
            }
          : reviewer?.kind === "session"
            ? { kind: "session", ...(reviewerSession ? { agent: reviewerSession } : {}) }
            : undefined;
      const outcome = await submitWorkSequence({
        where,
        node: activeNodeId,
        readSources: freshGateSources,
        pluginChecks: () => startVendorPlugins(),
        lead: leadInput,
        ...(chosenWorker ? { chosenWorker } : {}),
        ...(workerOverride ? { workerOverride } : {}),
        workerPermission,
        ...(reviewerInput ? { reviewer: reviewerInput } : {}),
        findReuse: ({ choice, dir, excludeId }) =>
          everyone.find(
            (a) =>
              a.id !== excludeId &&
              a.role === "worker" &&
              a.plugin === choice.plugin &&
              a.model === choice.model &&
              accountOf(a) === choice.account &&
              wsKey(a.cwd) === wsKey(dir),
          ),
        createAgent: (req) => api.createAgent(req),
        setModel: (id, model, wanted) => api.setModel(id, model, wanted),
        applyPermission: (agent, perm) => applyPermission(agent, perm),
        createRun: ({ planner: plannerAgent, worker: workerAgent, reviewer: reviewAgent }) =>
          api.createRun({
            request: snapshot.text.trim(),
            title: title.trim() || null,
            planner: plannerAgent.id,
            ...runSessionFields(chosenSession),
            worker: workerAgent.id,
            escalate: escalate || null,
            reviewer: reviewAgent?.id ?? null,
            auto_approve: false,
            max_parallel: maxParallel ? Number(maxParallel) : null,
            max_attempts: null,
            team: null,
            attachments: snapshot.files.map(({ name, mime, data }) => ({ name, mime, data })),
            policy: {
              ...presetPolicy(preset),
              continuation: continuation ? { max_attempts: continuationAttempts, interval_seconds: continuationInterval, stuck_minutes: null } : null,
              budget: {
                max_usd: maxUsd ? Number(maxUsd) : null,
                max_minutes: maxMinutes ? Number(maxMinutes) : null,
                max_tokens: maxTokens ? Math.round(Number(maxTokens) * 1000) : null,
              },
            },
          }),
      });
      if (!current()) return setError(submissionScopeChanged);
      if (!outcome.ok) {
        setError(outcome.error);
        return;
      }
      if (chosenImport) setImportPick(undefined);
      applyRetained(retainSubmittedDraft(snapshot, captureCurrent()));
      if (onStarted) onStarted({ kind: "run", id: outcome.run.id });
      else navigate("runs", outcome.run.id);
    } catch (err) {
      if (!current()) return setError(submissionScopeChanged);
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (isImeEvent(e)) return;
    // Enter sends (Ctrl/Cmd+Enter too); Shift+Enter is a newline, as in a conversation.
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  }

  const pickFolder = window.crossagents?.pickFolder;
  /** Uses the path typed for a remote hub, as if it had come from the dialog. */
  const useManualPath = () => {
    const dir = manualPath.trim();
    if (!dir) return;
    const known = list.find((w) => w.key === wsKey(dir));
    if (known) {
      setFolder(undefined);
      selectWorkspace(known.key);
    } else setFolder(dir);
    setPathEntry(false);
  };
  const pickRemoteDir = (dir: string) => {
    setDirPickerOpen(false);
    setPathEntry(false);
    setManualPath("");
    const known = list.find((w) => w.key === wsKey(dir));
    if (known) {
      setFolder(undefined);
      selectWorkspace(known.key);
    } else {
      setFolder(dir);
    }
  };
  const centreLabel = localNode?.hostname || "中心";
  const browseTargetNode = isRemoteNode ? activeRemote.id : "local";
  const browseTargetLabel = isRemoteNode ? activeRemote.name : centreLabel;
  const browseTargetOs = isRemoteNode ? activeRemote.os : localNode?.os;
  const browseInitialPath = folder ?? current?.path ?? (isRemoteNode ? activeRemote.default_cwd : "");

  const wsItems: MenuItem[] = [
    // A chat may live outside any project; a run always works in one.
    ...(mode === "chat"
      ? [
          {
            kind: "item",
            key: "none",
            label: t("home.noProject"),
            sub: t("home.noProjectHint"),
            icon: <Icon name="chat" size={14} />,
            on: !folder && !current,
            onPick: () => {
              setFolder(undefined);
              selectWorkspace("");
            },
          } satisfies MenuItem,
        ]
      : []),
    ...list.map(
      (w): MenuItem => ({
        kind: "item",
        key: w.key,
        label: w.name,
        sub: w.path,
        icon: <span className={`ws-dot av-${hueOf(w.key)}`} />,
        on: !folder && current?.key === w.key,
        onPick: () => {
          setFolder(undefined);
          selectWorkspace(w.key);
        },
      }),
    ),
    ...(manualOnly
      ? [
          {
            kind: "item",
            key: "browse",
            label: `浏览 ${browseTargetLabel} 目录…`,
            sub: `直接查看并选择 ${browseTargetLabel} 上的文件夹`,
            icon: <Icon name="folder" size={14} />,
            onPick: () => setDirPickerOpen(true),
          } satisfies MenuItem,
          {
            kind: "item",
            key: "path",
            label: isRemoteNode ? `手动输入 ${activeRemote.name} 路径…` : "手动输入中心路径…",
            sub: isRemoteNode
              ? `这个路径在 ${activeRemote.name}（${activeRemote.os}）上`
              : "这个路径在中心那台机器上；建 agent 时 hub 会校验",
            icon: <Icon name="folder" size={14} />,
            onPick: () => {
              if (!manualPath && isRemoteNode && activeRemote.default_cwd) setManualPath(activeRemote.default_cwd);
              setPathEntry(true);
            },
          } satisfies MenuItem,
        ]
      : pickFolder
        ? [
            {
              kind: "item",
              key: "pick",
              label: t("home.pickFolder"),
              icon: <Icon name="folder" size={14} />,
              onPick: async () => {
                const dir = await pickFolder();
                if (!dir) return;
                const known = list.find((w) => w.key === wsKey(dir));
                if (known) {
                  setFolder(undefined);
                  selectWorkspace(known.key);
                } else setFolder(dir);
              },
            } satisfies MenuItem,
          ]
        : []),
  ];

  const switchTargetNode = (nextNodeId: string) => {
    selectNode(nextNodeId);
    setFolder(undefined);
    selectWorkspace("");
    setSessionId(undefined);
    setImportPick(undefined);
    setPathEntry(false);
    setDirPickerOpen(false);
    setManualPath("");
  };
  const nodeItems: MenuItem[] =
    remoteNodes.length > 0
      ? [
          {
            kind: "item",
            key: "node:local",
            label: centreLabel,
            sub: `中心 · 在线${localNode?.plugins?.filter((p) => p.installed).length ? ` · ${localNode.plugins.filter((p) => p.installed).map((p) => vendorLabel(p.name)).join(" / ")}` : ""}`,
            icon: <OsIcon os={normalizeNodeOs(localNode?.os)} size={14} />,
            on: !isRemoteNode,
            onPick: () => switchTargetNode(""),
          },
          ...remoteNodes.map((n): MenuItem => {
            const installed = (n.plugins ?? []).filter((p) => p.installed).map((p) => vendorLabel(p.name));
            return {
              kind: "item",
              key: `node:${n.id}`,
              label: n.name,
              sub: n.online
                ? `在线${installed.length ? ` · ${installed.join(" / ")}` : ` · ${n.os}`}`
                : "离线（请在该机器运行 crossagents node run）",
              icon: <OsIcon os={normalizeNodeOs(n.os)} size={14} />,
              on: activeNodeId === n.id,
              disabled: !n.online,
              onPick: () => switchTargetNode(n.id),
            };
          }),
        ]
      : [];

  /**
   * Models by vendor; a vendor with several logins gets a group per login, so picking a model
   * also picks who pays for it.
   */
  const modelMenu = (isOn: (c: Choice) => boolean, onPick: (c: Choice) => void): MenuItem[] => {
    const favItems: MenuItem[] = [];
    const grouped = offered.flatMap((p: PluginInfo): MenuItem[] => {
      const logins = accountsOf(p.name);
      const label = vendorLabel(p.name, p);
      const groups = loginGroups(p, logins, activeNodeId).map((group) => ({
        account: group.login?.id,
        title: logins.length > 1
          ? `${label} · ${group.login?.label || group.login?.id}`
          : label,
        view: group.view,
      }));
      return groups.flatMap(({ account, title, view }): MenuItem[] => {
        const header: MenuItem = { kind: "header", key: `h-${p.name}-${account ?? ""}`, label: title };
        const refreshError = vendorCatalogBlockReason(p.name, p.model_revision, catalogRefresh);
        const reason = refreshError ?? view.problem ?? (view.stale ? "模型目录与账号数据版本不一致，正在重新读取" : undefined);
        if (!view || reason || view.loginMissing) {
          return [header, {
            kind: "item",
            key: `unavailable-${p.name}-${account ?? ""}`,
            label: reason ?? "模型目录不可用",
            sub: "请刷新或重新选择账号",
            disabled: true,
            onPick: () => undefined,
          }];
        }
        if (!view.models.length) {
          return [header, {
            kind: "item",
            key: `empty-${p.name}-${account ?? ""}`,
            label: view.known ? "没有可用模型" : "尚未确认模型列表",
            sub: view.known ? "该登录已确认没有可用模型" : "暂未取得该登录的模型报告",
            disabled: true,
            onPick: () => undefined,
          }];
        }
        const selected = view.models.find((model) =>
          isOn({ plugin: p.name, model: model.id, ...(account ? { account } : {}) }))?.id;
        const ordered = reasoningModels(view.reasoning, view.models.map((model) => model.id), selected);
        return [
          header,
          ...ordered.map((m): MenuItem => {
            const choice: Choice = { plugin: p.name, model: m, ...(account ? { account } : {}) };
            const meta = findModel(view, m);
            const display = modelDisplay(p.name, m, nodeAccounts, account);
            const fkey = favoriteKey(p.name, m, account);
            const starred = favorites.has(fkey);
            const item: MenuItem = {
              kind: "item",
              key: `${p.name}/${account ?? ""}/${m}`,
              label: usesVariantReasoning(view.reasoning) ? prettyModel(cursorMode(m).base) : meta?.name ?? display.label,
              sub: meta ? modelSubText(meta) : m,
              searchText: [label, meta ? modelSearchText(meta) : display.description].filter(Boolean).join(" "),
              icon: <VendorMark plugin={p} size={14} />,
              on: isOn(choice),
              starred,
              onToggleStar: () => toggleFavorite(fkey),
              onPick: () => {
                rememberConfirmedModel(view, m);
                onPick(choice);
              },
            };
            if (starred) favItems.push({ ...item, key: `fav/${item.key}` });
            return item;
          }),
        ];
      });
    });
    return favItems.length > 0 ? [{ kind: "header", key: "h-fav", label: "常用模型" }, ...favItems, ...grouped] : grouped;
  };
  const same = (a: Choice | undefined, b: Choice) => !!a && a.plugin === b.plugin && a.model === b.model && (a.account ?? "") === (b.account ?? "");

  const leadItems: MenuItem[] = [
    ...modelMenu(
      (c) => lead?.kind === "model" && same(lead, c),
      (c) => choose({ kind: "model", ...c }),
    ),
    ...(planners.length ? [{ kind: "header", key: "h-agents", label: t("home.existing") } satisfies MenuItem] : []),
    ...planners.map(
      (a): MenuItem => ({
        kind: "item",
        key: `a/${a.name}`,
        label: sessionLabel(a),
        sub: [agentTitle(a), relationText(a)].filter(Boolean).join(" · "),
        icon: <Avatar agent={a} size={18} />,
        on: lead?.kind === "agent" && lead.name === a.name,
        onPick: () => choose({ kind: "agent", name: a.name }),
      }),
    ),
  ];

  const chatItems = modelMenu(
    (c) => same(chatModel, c),
    (c) => {
      setChatPick(c);
      save(CHAT_MODEL_KEY, c);
    },
  );
  // A new session first, then the workspace's own; unusable ones stay listed, disabled, with
  // the reason (the hub's words for what holds a busy one).
  const importList = importable.data ?? [];
  const IMPORT_CAP = 5;
  const shownImports = importShowAll ? importList : importList.slice(0, IMPORT_CAP);
  const sessionItems: MenuItem[] = [
    {
      kind: "item",
      key: "fresh",
      label: t("home.newSession"),
      sub: t("home.newSessionHint"),
      on: !chosenSession && !chosenImport,
      onPick: () => {
        setSessionId(undefined);
        setImportPick(undefined);
      },
    },
    ...((sessions.data?.length ?? 0) > 0 ? [{ kind: "header", key: "h-sessions", label: t("session.existing") } satisfies MenuItem] : []),
    ...(sessions.data ?? []).map((s): MenuItem => {
      const use = usabilityOf(s);
      // The reason first: read left to right, it is what the line must not truncate away.
      const parts: string[] = [];
      if (use.reason) parts.push(t(use.reason.key, use.reason.vars));
      else if (use.hint) parts.push(t(use.hint.key, use.hint.vars));
      parts.push(s.agent.model ?? s.agent.plugin, t(sessionStateKey(s.state)));
      if (s.last_execution) parts.push(s.last_execution);
      return {
        kind: "item",
        key: `s/${s.agent.id}`,
        label: displayName(s.agent),
        sub: parts.join(" · "),
        searchText: [s.agent.topic, s.agent.cwd, s.agent.model, s.agent.plugin].filter(Boolean).join(" "),
        subDir: "ltr",
        icon: <Avatar agent={s.agent} size={18} />,
        on: chosenSession?.agent.id === s.agent.id,
        disabled: !use.selectable,
        onPick: () => {
          setSessionId(s.agent.id);
          setImportPick(undefined);
        },
      };
    }),
    ...(importList.length > 0 || sessionRepo
      ? [{ kind: "header", key: "h-import", label: importAllDirs ? `${t("session.localCli")}（全部目录）` : t("session.localCli") } satisfies MenuItem]
      : []),
    ...shownImports.map((c): MenuItem => {
      const p = pluginInfoOf(c.plugin);
      const vendor = p?.display_name ?? vendorLabel(c.plugin, p);
      return {
        kind: "item",
        key: `imp/${c.session_id}`,
        label: c.title || c.session_id.slice(0, 8),
        sub: [
          c.model ? shortModelLabel(c.model) : vendor,
          t("session.importTurns", { n: c.turns }),
          shortAgo(c.updated_at),
          (!sessionRepo || importAllDirs) && c.cwd ? wsName(c.cwd) : undefined,
        ]
          .filter(Boolean)
          .join(" · "),
        searchText: [c.title, c.cwd, c.model, c.session_id, c.plugin, vendor].filter(Boolean).join(" "),
        subDir: "ltr",
        icon: <VendorMark plugin={p ?? c.plugin} size={16} />,
        on: chosenImport?.session_id === c.session_id,
        onPick: () => {
          setImportPick(c);
          setSessionId(undefined);
        },
      };
    }),
    ...(importList.length > IMPORT_CAP
      ? [
          {
            kind: "item",
            key: "imp-more",
            label: importShowAll ? "收起本地会话" : `显示全部 ${importList.length} 条本地 CLI 会话`,
            keepOpen: true,
            onPick: () => setImportShowAll((v) => !v),
          } satisfies MenuItem,
        ]
      : []),
    ...(sessionRepo
      ? [
          {
            kind: "item",
            key: "imp-scope",
            label: importAllDirs ? "仅看当前项目的本地 CLI 会话" : "查看所有目录的本地 CLI 会话",
            keepOpen: true,
            onPick: () => {
              setImportAllDirs((v) => !v);
              setImportShowAll(false);
            },
          } satisfies MenuItem,
        ]
      : []),
  ];
  const pickVariant = (model: string) => {
    if (!activeChoice) return;
    const next = { ...activeChoice, model };
    rememberConfirmedModel(viewForChoice(next.plugin, next.account), next.model);
    if (mode === "chat") {
      setChatPick(next);
      save(CHAT_MODEL_KEY, next);
    } else choose({ kind: "model", ...next });
  };
  const effortFooter =
    modelReasoning.kind === "variants" ? (
      <>
        <span className="menu-footer-label">{t("home.effort")}</span>
        <div className="effort-pills">
          {modelReasoning.variants.map((v) => (
            <button
              key={v.model}
              type="button"
              className={`effort-pill ${v.active ? "on" : ""}`}
              title={v.model}
              onClick={() => pickVariant(v.model)}
            >
              {v.label}
            </button>
          ))}
        </div>
      </>
    ) : modelReasoning.kind === "effort" ? (
      <>
        <span className="menu-footer-label">{t("home.effort")}</span>
        <div className="effort-pills">
          <button type="button" className={`effort-pill ${!effortWanted ? "on" : ""}`} onClick={() => setEffort("")}>
            {t("home.effortDefault")}
          </button>
          {modelReasoning.levels.map((l) => (
            <button
              key={l.value}
              type="button"
              className={`effort-pill ${effortOn === l.value ? "on" : ""}`}
              onClick={() => setEffort(l.value)}
            >
              {l.label}
            </button>
          ))}
        </div>
      </>
    ) : undefined;
  /** "Claude Opus 5.5", plus the login when the vendor has more than one. */
  const choiceModelName = (c: Choice): string => {
    const p = pluginInfoOf(c.plugin);
    if (p && usesVariantReasoning(p)) return prettyModel(cursorMode(c.model).base);
    const meta = findModel(viewForChoice(c.plugin, c.account), c.model);
    return meta?.name ?? modelDisplay(c.plugin, c.model, nodeAccounts, c.account).label;
  };
  const choiceLabel = (c: Choice) => {
    const p = pluginInfoOf(c.plugin);
    const login = accountsOf(c.plugin).length > 1 ? accountLabel(c.account) ?? t("home.defaultLogin") : undefined;
    const label = choiceModelName(c);
    return `${vendorLabel(c.plugin, p)} ${label}${login ? ` · ${login}` : ""}`;
  };
  /**
   * What a chip writes: only the model's own name, without the vendor and without a gateway's
   * word (`DeepSeek V4.1 Flash`, not `With Tokenhub Deepseek V4.1 Flash`). The mark already names
   * the vendor, and a long account name here is what pushed the other chips onto a second line.
   * The whole name stays in the chip's tooltip.
   */
  const chipLabel = (c: Choice) => {
    const login = accountsOf(c.plugin).length > 1 ? accountLabel(c.account) ?? t("home.defaultLogin") : undefined;
    const label = choiceModelName(c);
    return `${shortModelLabel(label)}${login ? ` · ${login}` : ""}`;
  };

  const wsLabel = folder ? wsName(folder) : current?.name;
  // @ references a past session or names a helper / model to recruit one on.
  const mention = useMention(ref, setRequest, [
    ...(mode === "chat" ? sessionMentionsFor(agents.data ?? [], sessionRefs.add) : []),
    ...mentionsFor(cwd ? here.filter((a) => !a.config || !(a.config as Record<string, unknown>).spawned_by_agent) : [], offered),
  ]);
  const selectionHint = activeProblem?.code === "unsupported-effort" ? (
    <>
      {activeProblem.reason}{" "}
      <button type="button" className="link" onClick={() => setEffort("")}>清除档位</button>
    </>
  ) : activeProblem?.reason;
  const missing =
    !agents.data || !plugins.data
      ? undefined
      : isRemoteNode && !activeRemote.online
        ? `节点「${activeRemote.name}」当前离线，请在该机器上运行 crossagents node run`
        : sessionUse && !sessionUse.selectable && sessionUse.reason
          ? t(sessionUse.reason.key, sessionUse.reason.vars)
          : attachmentProblem
          ? attachmentProblem
          : selectionHint
            ? selectionHint
            : mode === "run" && reviewerProblem
              ? `${reviewerProblem.reason} 请在「选项」中重新选择审核模型。`
              : mode === "run" && workerProblem
                ? `${workerProblem.reason} 请在「选项」中重新选择执行者或模型。`
                : catalogStartBlocked
                  ? catalogStartReason
                  : !chosenSession && !chosenImport && !offered.length
                    ? isRemoteNode
                      ? `节点「${activeRemote.name}」上没有检测到可用的 CLI 模型`
                      : t("home.noModels")
                    : mode === "run" && !where
                      ? t("home.needWorkspace")
                      : undefined;

  return (
    <div className={`page ${compact ? "home-compact-page" : ""}`}>
      <div className={`page-inner home ${compact ? "home-compact" : ""}`}>
        <div className="hero">
          {!compact && <BrandMark size={30} />}
          {!compact && <h1>{t("home.title")}</h1>}
          <div className="segmented mode-pick" role="radiogroup" aria-label={t("home.mode")}>
            <button className={mode === "chat" ? "active" : ""} role="radio" aria-checked={mode === "chat"} onClick={() => setMode("chat")} title={t("home.chatHint")}>
              <Icon name="chat" size={14} />
              {t("home.chat")}
            </button>
            <button
              className={mode === "run" ? "active" : ""}
              role="radio"
              aria-checked={mode === "run"}
              disabled={!remoteSupportsWorkspaces}
              onClick={() => setMode("run")}
              title={!remoteSupportsWorkspaces ? "该远程节点版本暂不支持 Work 工作区操作，请更新该节点上的 crossagents" : t("home.runHint")}
            >
              <Icon name="tasks" size={14} />
              {t("home.run")}
            </button>
          </div>
        </div>

        <QuestionCards agents={everyone} />
        <div
          className={`composer home-composer ${sessionRefs.dragOver ? "drop-session-over" : ""}`}
          onDrop={(e) => {
            if (!sessionRefs.onDrop(e)) files.onDrop(e);
          }}
          onDragOver={(e) => {
            if (mode === "chat") sessionRefs.onDragOver(e);
            files.onDragOver(e);
          }}
          onDragLeave={sessionRefs.onDragLeave}
        >
          {sessionRefs.dragOver && <div className="composer-drop-hint">松手引用该会话（只读上下文）</div>}
          {mention.menu}
          {modelChoices && (
            <div className="model-choices" role="group" aria-label="选择要切换的模型">
              <span className="small muted">「{modelChoices.query}」需要确认模型，请选择明确的登录与真实模型 ID：</span>
              {modelChoices.hits.map((hit) => (
                <button
                  key={`${hit.plugin}/${hit.account ?? ""}/${hit.model.id}`}
                  type="button"
                  className="chip"
                  title={`${hit.model.id} · ${hit.plugin}`}
                  onClick={() => void chooseModelCandidate(hit)}
                >
                  {hit.model.name} · {hit.model.id} · {vendorLabel(hit.plugin, pluginInfoOf(hit.plugin))}
                  {hit.account ? ` · ${accountLabel(hit.account) ?? hit.account}` : ""}
                </button>
              ))}
              <button type="button" className="ghost small" onClick={() => setModelChoices(undefined)}>
                取消
              </button>
            </div>
          )}
          <HeldSessionRefs refs={sessionRefs.held} onRemove={sessionRefs.remove} onCycleMode={sessionRefs.cycleMode} />
          <HeldFiles files={files.held} onRemove={files.remove} />
          {draftNote && <div className="small dim">{draftNote}</div>}
          <textarea
            onPaste={files.onPaste}
            ref={ref}
            rows={3}
            value={request}
            onChange={(e) => {
              const next = e.target.value;
              setRequest(next);
              // Editing the draft invalidates candidates that were produced for the old text.
              setModelChoices((choices) => homeChoicesForDraft(choices, next));
              mention.sync();
            }}
            onClick={mention.sync}
            onKeyDown={(e) => mention.onKeyDown(e) || onKey(e)}
            placeholder={t(mode === "chat" ? "home.chatPlaceholder" : "home.placeholder")}
            autoFocus
          />
          {pathEntry && (
            <div className="home-path">
              <input
                data-field="cwd"
                value={manualPath}
                onChange={(e) => setManualPath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isImeEvent(e)) {
                    e.preventDefault();
                    useManualPath();
                  } else if (e.key === "Escape") setPathEntry(false);
                }}
                placeholder={
                  isRemoteNode
                    ? `${activeRemote.name} 上的路径，例如 ${activeRemote.default_cwd || "/Users/you/project"}`
                    : "中心上的路径，例如 /home/me/project 或 C:\\work\\project"
                }
                aria-label={isRemoteNode ? `${activeRemote.name} 上的路径` : "中心上的路径"}
                autoFocus
              />
              <button type="button" className="primary small" onClick={useManualPath} disabled={!manualPath.trim()}>
                用这个路径
              </button>
              <button type="button" className="ghost small" onClick={() => setDirPickerOpen(true)}>
                浏览目录
              </button>
              <button type="button" className="ghost small" onClick={() => setPathEntry(false)}>
                取消
              </button>
            </div>
          )}
          {dirPickerOpen && (
            <RemoteDirPicker
              node={browseTargetNode}
              label={browseTargetLabel}
              os={browseTargetOs}
              initialPath={browseInitialPath}
              onSelect={pickRemoteDir}
              onClose={() => setDirPickerOpen(false)}
            />
          )}
          {/* Two parts that keep their place in both modes: the chips a start is set up with
              wrap among themselves on the left, the actions stay pinned to the bottom right.
              As one wrapping row with a spacer, the send button dropped into the middle of a
              second row as soon as the chips needed one, so Chat and Work looked different. */}
          <div className="bar">
            <div className="bar-chips">
              {nodeItems.length > 0 && (
                <ChipMenu
                  icon={<OsIcon os={normalizeNodeOs(isRemoteNode ? activeRemote.os : localNode?.os)} size={14} />}
                  label={isRemoteNode ? activeRemote.name : centreLabel}
                  title={`执行机器：${isRemoteNode ? `${activeRemote.name}（${activeRemote.os}）` : `${centreLabel}（中心）`}`}
                  items={nodeItems}
                  up
                />
              )}
              <ChipMenu
                icon={wsLabel ? <span className={`ws-dot av-${hueOf(wsKey(folder ?? current!.path))}`} /> : <Icon name={mode === "chat" ? "chat" : "folder"} size={14} />}
                label={wsLabel ?? (isRemoteNode ? `${activeRemote.name} · 随便聊聊` : remote ? "输入中心上的路径" : t(mode === "chat" ? "home.noProject" : "home.chooseWorkspace"))}
                title={folder ?? current?.path}
                items={wsItems}
                up
              />
              {(sessionRepo || chatsOnly || chosenSession || chosenImport || (importable.data?.length ?? 0) > 0) && (
                <ChipMenu
                  icon={
                    chosenImport ? (
                      <VendorMark plugin={chosenImport.plugin} size={16} />
                    ) : chosenSession ? (
                      <Avatar agent={chosenSession.agent} size={16} />
                    ) : (
                      <Icon name="chat" size={14} />
                    )
                  }
                  label={
                    chosenImport
                      ? `${shortImportTitle(chosenImport.title, chosenImport.session_id)} · ${t("session.importTag")}`
                      : chosenSession
                        ? `${displayName(chosenSession.agent)}${sessionUse?.restore ? ` · ${t("session.willRestore")}` : ""}`
                        : t("home.newSession")
                  }
                  title={t("home.session")}
                  items={sessionItems}
                  searchable
                  searchPlaceholder="搜索会话、标题、目录、模型…"
                  emptyText="没有匹配的会话"
                  up
                />
              )}
              {mode === "chat" && !chosenSession && !chosenImport && chatDisplayChoice && (
                <ChipMenu
                  className="chip-model"
                  icon={<VendorMark plugin={chatDisplayChoice.plugin} size={14} />}
                  label={`${chipLabel(chatDisplayChoice)}${reasoningTag ? ` · ${reasoningTag}` : ""}${chatProblem ? " · 需重选" : ""}`}
                  title={`${t("home.model")} · ${choiceLabel(chatDisplayChoice)}${reasoningTag ? ` · ${reasoningTag}` : ""}${chatProblem ? ` · ${chatProblem.reason}` : ""}（Ctrl+Shift+M）`}
                  items={chatItems}
                  searchable
                  searchPlaceholder="搜索模型名称、别名或 ID…"
                  footer={effortFooter}
                  openSignal={modelOpenSignal}
                  up
                />
              )}
              {mode === "run" && !chosenSession && !chosenImport && lead && (
                <ChipMenu
                  className="chip-model"
                  icon={leadAgent ? <Avatar agent={leadAgent} size={16} /> : <VendorMark plugin={leadPlugin!} size={14} />}
                  label={leadAgent
                    ? `${displayName(leadAgent)}${leadProblem ? " · 需重选" : ""}`
                    : lead.kind === "model"
                      ? `${chipLabel(lead)}${reasoningTag ? ` · ${reasoningTag}` : ""}${leadProblem ? " · 需重选" : ""}`
                      : ""}
                  title={leadAgent
                    ? `${t("home.lead")}${leadProblem ? ` · ${leadProblem.reason}` : ""}`
                    : lead.kind === "model"
                      ? `${t("home.lead")} · ${choiceLabel(lead)}${reasoningTag ? ` · ${reasoningTag}` : ""}${leadProblem ? ` · ${leadProblem.reason}` : ""}（Ctrl+Shift+M）`
                      : t("home.lead")}
                  items={leadItems}
                  searchable
                  searchPlaceholder="搜索模型名称、别名或 ID…"
                  footer={effortFooter}
                  openSignal={modelOpenSignal}
                  up
                />
              )}
            </div>
            <div className="bar-actions">
              {files.picker}
              {/* Both modes set their options behind this button: a chat's permission, a run's
                  worker, budget and continuation. With the chat's permission on the bar itself,
                  Chat carried one chip more than Work and wrapped a row earlier. */}
              <button
                type="button"
                className={`icon-btn options-btn ${options ? "on" : ""}`}
                onClick={() => setOptions(!options)}
                aria-expanded={options}
                title={t("home.options")}
                aria-label={t("home.options")}
              >
                <Icon name="sliders" size={15} />
              </button>
              <button
                className="primary send"
                disabled={!ready}
                onClick={submit}
                aria-label={t(mode === "chat" ? "home.send" : "home.start")}
                title={t(mode === "chat" ? "home.sendHint" : "home.startHint")}
              >
                <Icon name="send" size={16} />
              </button>
            </div>
          </div>
        </div>

        {chosenSession && chosenSessionProblem && !error && (
          <div className="small dim" role="status">
            {chosenSessionProblem.reason} 继续使用该会话时沿用原绑定；如需更换请在会话内重新选择模型。
          </div>
        )}
        {(catalogRefresh.pending ||
          (catalogRefresh.blocked && !catalogRefresh.vendorStatus.confirmed && !catalogRefresh.vendorStatus.error && catalogRefresh.phase !== "failed")) && (
          <div className="small dim" role="status">
            {catalogRefresh.pending ? "模型目录刷新中，请稍候…" : catalogRefreshBlockReason(catalogRefresh)}
          </div>
        )}
        {(catalogRefresh.phase === "failed" ||
          (!catalogRefresh.vendorStatus.confirmed && !!catalogRefresh.vendorStatus.error)) && (
          <div className="home-note small danger" role="alert">
            {catalogRefreshBlockReason(catalogRefresh)}{" "}
            <button
              type="button"
              className="ghost small"
              onClick={() => void requestCatalogRefresh({ ready: waitForSourceRefresh })}
            >
              重试刷新模型目录
            </button>
          </div>
        )}
        {startGate?.reason &&
          selectionGateHasReadProblem(startGate.reason) &&
          catalogRefresh.phase !== "failed" &&
          catalogRefresh.vendorStatus.confirmed && (
            <div className="home-note small danger" role="alert">
              {startGate.reason}{" "}
              <button
                type="button"
                className="ghost small"
                onClick={() => void requestCatalogRefresh({ ready: waitForSourceRefresh })}
              >
                重试刷新模型目录
              </button>
            </div>
          )}
        {vendorStartBlock && !catalogRefresh.pending && catalogRefresh.phase !== "failed" && (
          <div className="home-note small danger" role="alert">
            {vendorStartBlock}{" "}
            <button type="button" className="ghost small" onClick={() => void retryVendorCatalog()}>
              重新同步官方源
            </button>
          </div>
        )}
        {/* The line under the box keeps its place in both modes: turning Chat into Work must
            not move the greeting above it. */}
        <div className="home-note">
          {missing ? (
            <span>{missing}</span>
          ) : chosenImport && mode === "chat" && !request.trim() ? (
            <span>{t("session.importHint")}</span>
          ) : (
            mode === "run" && (
              <span>
                {t(preset === "full" ? "home.whereFull" : "home.where")}
                {preset !== "manual" && (
                  <button type="button" className="link" onClick={() => setOptions(true)}>
                    {" · "}
                    {PRESETS.find((p) => p.key === preset)?.label}
                  </button>
                )}
                {preset === "full" && !maxUsd && !maxMinutes && !maxTokens && <span className="warn-text"> · {t("home.noCaps")}</span>}
              </span>
            )
          )}
        </div>

        {options && (mode === "chat" ? (
          // A chat's options: how its agent may act. The pick is the chat's own when one is
          // chosen, else the agent a new chat would create.
          <div className="card form home-options">
            <Field label={t("home.permission")}>
              <PermissionPicks
                label={t("home.permission")}
                value={chatPermission}
                onChange={setChatPerm}
                bypassOnlyReason={bypassOnlyReasonOf(pluginInfoOf(chosenImport?.plugin ?? chosenSession?.agent.plugin ?? chatDisplayChoice?.plugin))}
              />
            </Field>
            {remoteSupportsWorkspaces && cwd && !chosenSession && !chosenImport && (
              <div className="field">
                <span>分支隔离</span>
                <label className="field-check">
                  <input type="checkbox" checked={chatWorktree} onChange={(e) => setChatWorktree(e.target.checked)} />
                  在独立 Git worktree 中开启（不改动当前分支）
                </label>
              </div>
            )}
          </div>
        ) : (
          <div className="card form home-options">
            <div className="row" style={{ alignItems: "flex-start" }}>
              <Field label={t("home.preset")}>
                <select value={preset} onChange={(e) => setPreset(e.target.value as Preset)} title={PRESETS.find((p) => p.key === preset)?.hint}>
                  {PRESETS.map((p) => (
                    <option key={p.key} value={p.key} title={p.hint}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label={t("home.titleField")}>
                <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t("home.titlePlaceholder")} />
              </Field>
            </div>
            <div className="row" style={{ alignItems: "flex-start" }}>
              <Field label={t("home.worker")}>
                <AgentSelect agents={workers} value={chosenWorker?.name ?? ""} onChange={chooseWorker} empty={t("home.auto")} />
                {/* What the default worker may do without asking; the lead keeps its own setting. */}
                <div className="permission-line">
                  <span className="small muted">{t("home.permission")}</span>
                  <PermissionPicks
                    variant="compact"
                    label={t("home.permission")}
                    value={workerPermission}
                    onChange={setWorkPerm}
                    bypassOnlyReason={bypassOnlyReasonOf(workerPlugin)}
                  />
                </div>
                <div className="reasoning-picks">
                  <ReasoningPicks
                    plugin={workerReasoningPlugin}
                    model={workerSetting.model}
                    effort={workerSetting.effort}
                    onChange={(model, effort) => setWorkerReasoning({ key: workerKey, choice: { model, effort } })}
                  />
                  {workerProblem && <span className="small danger" role="alert">{workerProblem.reason}</span>}
                </div>
              </Field>
              <Field label={t("home.escalate")}>
                <AgentSelect agents={workers} value={escalate} onChange={setEscalate} empty={t("home.notUsed")} />
              </Field>
              <div className="field">
                <span>{t("home.reviewer")}</span>
                <ReviewerPicker optional catalog={reviewerModels} sessions={team.map((agent) => ({ agent }))}
                  value={reviewer} onChange={setReviewer} />
                {reviewer && <span className="muted">供未单独指定审核人的任务使用。默认按所选配置新开审核会话。</span>}
              </div>
            </div>
            <div className="row row-top">
              <div className="field">
                <span>{t("home.continuation")}</span>
                <label className="field-check"><input type="checkbox" checked={continuation} onChange={(e) => setContinuation(e.target.checked)} /> {t("home.continuationWake")}</label>
                <span className="muted">{t("home.continuationHint")}</span>
              </div>
              <Field label={t("home.continuationMaxAttempts")}>
                <input type="number" min={1} max={100} disabled={!continuation} value={continuationAttempts} onChange={(e) => setContinuationAttempts(Math.max(1, Math.min(100, Number(e.target.value) || 1)))} />
              </Field>
              <Field label={t("home.continuationInterval")}>
                <input type="number" min={1} max={86400} disabled={!continuation} value={continuationInterval} onChange={(e) => setContinuationInterval(Math.max(1, Math.min(86400, Number(e.target.value) || 1)))} />
              </Field>
            </div>
            <div className="row" style={{ alignItems: "flex-start" }}>
              <Field label={t("home.parallel")}>
                <input type="number" min={1} value={maxParallel} onChange={(e) => setMaxParallel(e.target.value)} placeholder="3" />
              </Field>
              <Field label={t("home.maxUsd")}>
                <input type="number" min={0} step="0.5" value={maxUsd} onChange={(e) => setMaxUsd(e.target.value)} placeholder={t("home.unlimited")} />
              </Field>
              <Field label={t("home.maxMinutes")}>
                <input type="number" min={1} value={maxMinutes} onChange={(e) => setMaxMinutes(e.target.value)} placeholder={t("home.unlimited")} />
              </Field>
              <Field label={t("home.maxTokens")}>
                <input type="number" min={1} value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} placeholder={t("home.unlimited")} />
              </Field>
            </div>
          </div>
        ))}
        {(error || sessions.error) && (
          <div style={{ marginTop: 12 }}>
            <ErrorBox error={error ?? t("session.loadFailed", { error: sessions.error ?? "" })} />
          </div>
        )}
      </div>
    </div>
  );
}

function AgentSelect({ agents, value, onChange, empty }: { agents: Agent[]; value: string; onChange: (v: string) => void; empty: string }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{empty}</option>
      {agents.map((a) => (
        <option key={a.id} value={a.name}>
          {agentLine(a)}
        </option>
      ))}
    </select>
  );
}
