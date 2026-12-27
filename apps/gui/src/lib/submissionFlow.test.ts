import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { AccountQuota } from "@bindings/AccountQuota";
import type { Agent } from "@bindings/Agent";
import type { CreateAgentRequest } from "@bindings/CreateAgentRequest";
import type { ModelInfo } from "@bindings/ModelInfo";
import type { PluginInfo } from "@bindings/PluginInfo";
import type { RunDetail } from "@bindings/RunDetail";
import { catalogForAgent, modelCandidateScope, resetConfirmedModelsForTest } from "./accountCatalog.ts";
import { applyVendorCatalogStatus, beginVendorCatalogConnection, currentCatalogRefresh, resetCatalogRefreshForTest } from "./catalogSync.ts";
import { currentConnectionScope, resetConnectionScopeForTest, setConnectionScope } from "./connectionScope.ts";
import { captureDraft } from "./draftSnapshot.ts";
import { homeEffortDraft, runHomeLeadingCandidate, type PendingModelHit } from "./homeFlow.ts";
import { emptyEffortClearChoice } from "./reasoning.ts";
import { runSessionModelSwitch } from "./sessionSwitch.ts";
import type { SelectionGateSources } from "./selectionGate.ts";
import { selectionActionError } from "./vendorSources.ts";
import { importedWorkerSelectionProblem, modelPickValue, workSubmitPreflight } from "./workerModels.ts";
import {
  approvePlanSequence,
  leadEffortWrite,
  planTaskProblem,
  planReviewerProblem,
  submitWorkSequence,
  workVendorPlugins,
  type PlanTaskInput,
} from "./workSubmitFlow.ts";

beforeEach(() => {
  resetCatalogRefreshForTest();
  resetConfirmedModelsForTest();
  resetConnectionScopeForTest();
});

const plugin = (name: string, models: string[], extra: Partial<PluginInfo> = {}): PluginInfo => ({
  name,
  models,
  all_models: models,
  shown: null,
  models_pinned: false,
  driver: "codex-native" as PluginInfo["driver"],
  capabilities: {} as PluginInfo["capabilities"],
  efforts: [],
  efforts_by_model: {},
  reasoning_mode: "effort_flag",
  ...extra,
});

const modelInfo = (id: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({
  id,
  name: id,
  description: null,
  context_window: null,
  ...extra,
});

const quota = (
  provider: string,
  id: string,
  models: ModelInfo[],
  extra: Partial<AccountQuota> = {},
): AccountQuota => ({
  account: {
    id,
    provider,
    label: id,
    codebuddy_site: null,
    home: `/home/${id}`,
    created_at: "2026-01-01T00:00:00Z",
  },
  status: { logged_in: true } as AccountQuota["status"],
  models,
  agents: [],
  ...extra,
});

const agent = (
  id: string,
  pluginName: string,
  model: string | null,
  extra: Partial<Agent> = {},
): Agent => ({
  id,
  name: id,
  name_source: "generated" as Agent["name_source"],
  plugin: pluginName,
  driver: null,
  model,
  role: "worker",
  home: "/repo",
  cwd: "/repo",
  config: {},
  status: "idle" as Agent["status"],
  created_at: "2026-01-01T00:00:00Z",
  profile: { display_name: null, title: null, avatar: null, avatar_image: null, color: null, persona: null },
  topic: null,
  archived_at: null,
  node: null,
  ...extra,
});

const agentFromRequest = (id: string, req: CreateAgentRequest): Agent =>
  agent(id, req.plugin, req.model, {
    role: req.role ?? "worker",
    cwd: req.cwd,
    config: req.config,
    ...(req.node ? { node: req.node } : {}),
  });

const sources = (plugins: PluginInfo[], accounts: AccountQuota[], node = ""): SelectionGateSources => ({
  plugins,
  accounts,
  refresh: currentCatalogRefresh(),
  node,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("an existing planner's pending effort is gated and validated only when it is actually written", async () => {
  const claudePlugin = plugin("claude", ["c1"], { model_revision: "rev-1", model_details: [modelInfo("c1")] });
  const claudeAccount = quota("claude", "cw", [modelInfo("c1")], { models_known: true, model_revision: "rev-1" });

  // Render-level vendor gating: only a planner whose effort will be written joins the gate.
  assert.deepEqual(
    workVendorPlugins({
      plannerWritePlugin: "codex",
      workerTemplateChosen: true,
      workerPlugin: "claude",
      workerOverride: false,
    }),
    ["codex"],
  );
  assert.deepEqual(
    workVendorPlugins({
      workerTemplateChosen: true,
      workerPlugin: "claude",
      workerOverride: false,
    }),
    [],
  );

  assert.deepEqual(
    leadEffortWrite(agent("p", "codex", "demo-a", { config: { effort: "low" } }), { value: "high", explicit: true }),
    { writes: true, wanted: "high" },
  );
  assert.deepEqual(
    leadEffortWrite(agent("p", "codex", "demo-a", { config: { effort: "low" } }), { value: "low", explicit: false }),
    { writes: false, wanted: "low" },
  );
  assert.deepEqual(
    leadEffortWrite(agent("p", "codex", "demo-a", { config: { effort: "low" } }), { value: "", explicit: true }),
    { writes: true, wanted: "" },
  );

  const scenario = (options: {
    efforts: string[];
    savedEffort?: string;
    leadEffort: { value?: string; explicit?: boolean };
  }) => {
    const codexPlugin = plugin("codex", ["demo-a"], {
      model_revision: "rev-1",
      efforts: options.efforts,
      model_details: [modelInfo("demo-a", { efforts: options.efforts })],
    });
    const codexAccount = quota("codex", "work", [modelInfo("demo-a", { efforts: options.efforts })], {
      models_known: true,
      model_revision: "rev-1",
    });
    const planner = agent("planner", "codex", "demo-a", {
      role: "planner",
      config: { account: "work", ...(options.savedEffort ? { effort: options.savedEffort } : {}) },
    });
    const worker = agent("worker", "claude", "c1", { role: "worker", config: { account: "cw" } });
    const calls = {
      setModel: [] as unknown[][],
      createAgent: [] as CreateAgentRequest[],
      createRun: [] as unknown[],
    };
    const task = submitWorkSequence({
      where: "/repo",
      node: "",
      readSources: () => sources([codexPlugin, claudePlugin], [codexAccount, claudeAccount]),
      pluginChecks: () =>
        workVendorPlugins({
          plannerWritePlugin: leadEffortWrite(planner, options.leadEffort)?.writes ? "codex" : undefined,
          workerTemplateChosen: true,
          workerPlugin: "claude",
          workerOverride: false,
        }),
      lead: { kind: "existing", agent: planner, effort: options.leadEffort },
      chosenWorker: worker,
      findReuse: () => undefined,
      createAgent: async (req) => {
        calls.createAgent.push(req);
        return agentFromRequest("created", req);
      },
      setModel: async (id, model, effort) => {
        calls.setModel.push([id, model, effort]);
        return agent(id, "codex", model, {
          name: planner.name,
          role: "planner",
          config: { account: "work", ...(effort ? { effort } : {}) },
        });
      },
      applyPermission: async () => {},
      createRun: async (args) => {
        calls.createRun.push(args);
        return { id: "run-1" };
      },
    });
    return { task, calls };
  };

  // High removed from the catalog while low stays: the saved low would pass validation, but
  // the pending high about to be written must stop the setModel and the run.
  {
    const { task, calls } = scenario({
      efforts: ["low"],
      savedEffort: "low",
      leadEffort: { value: "high", explicit: true },
    });
    const outcome = await task;
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.error, /high|档位/);
    assert.equal(calls.setModel.length, 0);
    assert.equal(calls.createRun.length, 0);
    assert.equal(calls.createAgent.length, 0);
  }

  // Reload the raw preference before building the menu. An invalid stored level must
  // not become "inherit low" just because there is no longer a matching menu item.
  for (const saved of ["high", "low", "", undefined]) {
    const draft = homeEffortDraft(saved === undefined ? undefined : JSON.parse(JSON.stringify(saved)));
    const { task, calls } = scenario({ efforts: ["low"], savedEffort: "low", leadEffort: draft });
    const outcome = await task;
    assert.equal(draft.explicit, saved !== undefined);
    assert.equal(draft.value, saved ?? "");
    assert.equal(outcome.ok, saved !== "high");
    if (!outcome.ok) assert.match(outcome.error, /high.*重新选择/);
    assert.deepEqual(calls.setModel, saved === "" ? [["planner", "demo-a", ""]] : []);
    assert.equal(calls.createAgent.length, 0);
    assert.equal(calls.createRun.length, saved === "high" ? 0 : 1);
  }

  // Codex's re-read is pending: no setModel, no run; the pending effort is preserved.
  {
    applyVendorCatalogStatus({
      model_overlays_v1: [{ name: "codex", refresh: "pending", status: { revision: "rev-1" } }],
    });
    const { task, calls } = scenario({
      efforts: ["low", "high"],
      savedEffort: "low",
      leadEffort: { value: "high", explicit: true },
    });
    const outcome = await task;
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.error, /尚未完成/);
    assert.equal(calls.setModel.length, 0);
    assert.equal(calls.createRun.length, 0);
    resetCatalogRefreshForTest();
  }

  // An existing planner whose effort is NOT written stays out of the vendor gate (legacy
  // behaviour) and can still start a Work.
  {
    applyVendorCatalogStatus({
      model_overlays_v1: [{ name: "codex", refresh: "pending", status: { revision: "rev-1" } }],
    });
    const { task, calls } = scenario({
      efforts: ["low", "high"],
      savedEffort: "low",
      leadEffort: { value: "low", explicit: false },
    });
    const outcome = await task;
    assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
    assert.equal(calls.setModel.length, 0);
    assert.equal(calls.createRun.length, 1);
    resetCatalogRefreshForTest();
  }

  // A supported pending effort writes exactly once and then starts the run.
  {
    const { task, calls } = scenario({
      efforts: ["low", "high"],
      savedEffort: "low",
      leadEffort: { value: "high", explicit: true },
    });
    const outcome = await task;
    assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
    assert.deepEqual(calls.setModel, [["planner", "demo-a", "high"]]);
    assert.equal(calls.createRun.length, 1);
    assert.equal(calls.createAgent.length, 0);
    if (outcome.ok) assert.equal(outcome.planner.id, "planner");
  }

  // An explicit clear writes the empty string and starts the run.
  {
    const { task, calls } = scenario({
      efforts: ["low", "high"],
      savedEffort: "high",
      leadEffort: { value: "", explicit: true },
    });
    const outcome = await task;
    assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
    assert.deepEqual(calls.setModel, [["planner", "demo-a", ""]]);
    assert.equal(calls.createRun.length, 1);
  }
});

test("a pending Work cannot continue on another Hub, connection generation or node with identical IDs", async () => {
  for (const change of ["hub", "reconnect", "node", "after-run"]) {
    setConnectionScope("old");
    const rows = [modelInfo("demo-a")];
    const catalog = plugin("codex", ["demo-a"]);
    const login = quota("codex", "acct", rows, { models_known: true });
    const choice = { plugin: "codex", account: "acct", model: "demo-a" };
    let node = "";
    const calls: string[] = [];
    const pause = deferred<void>();
    const started = deferred<void>();
    const delayed = async () => { started.resolve(); await pause.promise; };
    const task = submitWorkSequence({
      where: "/repo", node,
      readSources: () => sources([catalog], [{ ...login, node }], node),
      pluginChecks: () => ["codex"],
      lead: { kind: "model", choice },
      reviewer: { kind: "model", choice },
      findReuse: () => undefined,
      createAgent: async (req) => {
        calls.push(`${currentConnectionScope()}/${req.role}`);
        if (change !== "after-run" && req.role === "planner") await delayed();
        return agentFromRequest(String(req.role), req);
      },
      setModel: async () => assert.fail("unexpected switch"),
      applyPermission: async () => assert.fail("unexpected permission change"),
      createRun: async () => {
        calls.push(`${currentConnectionScope()}/run`);
        if (change === "after-run") await delayed();
        return { id: "old-run" };
      },
    });
    await started.promise;
    if (change === "node") node = "other";
    else if (change === "reconnect") {
      beginVendorCatalogConnection(23);
      applyVendorCatalogStatus({ model_overlays_v1: [] });
    } else setConnectionScope("new");
    pause.resolve();
    const outcome = await task;
    // Home only consumes the submitted draft and navigates for an ok outcome.
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.error, /连接或执行节点已切换.*重新选择/);
    assert.deepEqual(calls, change === "after-run"
      ? ["old/planner", "old/worker", "old/reviewer", "old/run"]
      : ["old/planner"]);
  }
});

test("plan approval stops after the first worker when an identical new Hub takes over", async () => {
  const current = sources([plugin("codex", ["demo-a", "demo-b"])], [
    quota("codex", "acct", [modelInfo("demo-a"), modelInfo("demo-b")], { models_known: true }),
  ]);
  const pause = deferred<void>();
  const calls: string[] = [];
  setConnectionScope("old");
  const task = approvePlanSequence({
    repo: "/repo", readSources: () => current,
    tasks: ["demo-a", "demo-b"].map((key) => ({ key, pick: modelPickValue("codex", key, "acct", ""), permission: null })),
    findAgentById: () => undefined,
    createAgent: async (req) => {
      calls.push(`${currentConnectionScope()}/${req.model}`);
      await pause.promise;
      return agentFromRequest("worker", req);
    },
    applyPermission: async () => assert.fail("unexpected permission change"),
    approveRun: async () => assert.fail("unexpected approval"),
  });
  assert.deepEqual(calls, ["old/demo-a"]);
  setConnectionScope("new");
  pause.resolve();
  const outcome = await task;
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.match(outcome.error, /连接或执行节点已切换/);
  assert.deepEqual(calls, ["old/demo-a"]);
});

test("a confirmed override survives removal of the imported lead's model during import", async () => {
  const catalog = (revision: string, ids: string[]) => {
    const rows = ids.map((id) => modelInfo(id, { efforts: ["low"] }));
    return sources([plugin("codex", ids, { model_revision: revision, model_details: rows })],
      [quota("codex", "acct", rows, { model_revision: revision, models_known: true })]);
  };
  let current = catalog("A", ["demo-a", "demo-b"]);
  const lead = { plugin: "codex", model: "demo-a", account: "acct" };
  const imported = agent("lead", lead.plugin, lead.model, { config: { account: lead.account } });
  const workerOverride = { model: "demo-b", effort: "low" };
  const pause = deferred<Agent>();
  const calls: CreateAgentRequest[] = [];
  const task = submitWorkSequence({
    where: "/repo", readSources: () => current, pluginChecks: () => ["codex"],
    lead: { kind: "imported", plugin: "codex", import: () => pause.promise },
    workerOverride,
    findReuse: () => assert.fail("no automatic worker"),
    createAgent: async (req) => { calls.push(req); return agentFromRequest("worker", req); },
    setModel: async () => assert.fail("must keep the imported lead"),
    applyPermission: async () => assert.fail("unexpected permission change"),
    createRun: async ({ planner, worker }) => {
      assert.equal(planner, imported);
      assert.equal(planner.model, "demo-a");
      assert.equal(worker.model, "demo-b");
      return { id: "run" };
    },
  });
  current = catalog("B", ["demo-b"]);
  const ui = { lead, plugins: current.plugins!, accounts: current.accounts!, node: "" };
  assert.equal(importedWorkerSelectionProblem({ ...ui, workerOverride }), undefined);
  assert.equal(importedWorkerSelectionProblem(ui)?.code, "missing-model");
  assert.equal(importedWorkerSelectionProblem({ ...ui, workerOverride, accounts: [] })?.code, "missing-login");
  assert.equal(importedWorkerSelectionProblem({ ...ui, workerOverride, plugins: [] })?.code, "missing-plugin");
  assert.equal(workSubmitPreflight({ sources: current, importedLead: lead, workerOverride }).ok, true);
  assert.equal(workSubmitPreflight({ sources: current, importedLead: lead }).ok, false);
  pause.resolve(imported);
  const result = await task;
  assert.equal(result.ok, true, result.ok ? "" : result.error);
  assert.deepEqual(calls.map((req) => [req.role, req.model, req.config]), [
    ["worker", "demo-b", { account: "acct", effort: "low" }],
  ]);
});

test("plan rows and approval keep a removed model only for the original session", async () => {
  const rows = [modelInfo("demo-b", { efforts: ["low"] })];
  const catalog = sources(
    [plugin("codex", ["demo-b"], { model_revision: "B", model_details: rows })],
    [quota("codex", "acct", rows, { model_revision: "B", models_known: true })],
  );
  const original = agent("original", "codex", "demo-a", { config: { account: "acct", effort: "high" } });
  const reuse: PlanTaskInput = {
    key: "task", pick: "agent:original", template: original, reuseSession: true, permission: null,
  };
  const fresh = { ...reuse, reuseSession: false };
  const approvals: Record<string, string | null>[] = [];
  const creates: CreateAgentRequest[] = [];
  const approve = (tasks: PlanTaskInput[]) => approvePlanSequence({
    repo: "/repo", tasks, readSources: () => catalog,
    findAgentById: (id) => id === original.id ? original : undefined,
    createAgent: async (req) => { creates.push(req); return agentFromRequest("new", req); },
    applyPermission: async () => assert.fail("unexpected permission change"),
    approveRun: async (assigned) => { approvals.push(assigned); return {} as RunDetail; },
  });

  for (const task of [
    fresh,
    { ...reuse, override: { model: "demo-a", effort: "" } },
    { ...reuse, template: undefined, pick: modelPickValue("codex", "demo-a", "acct", "") },
  ]) {
    const reason = planTaskProblem(task, catalog);
    assert.match(reason ?? "", /demo-a.*重新选择/);
    assert.deepEqual(await approve([task]), { ok: false, error: reason });
  }
  assert.equal(approvals.length, 0);
  assert.equal(planTaskProblem(reuse, catalog), undefined);
  assert.equal((await approve([reuse])).ok, true);
  assert.deepEqual(approvals, [{ task: "original" }]);
  assert.equal(creates.length, 0);
  assert.equal(original.model, "demo-a");
  assert.deepEqual(original.config, { account: "acct", effort: "high" });

  const loading = { ...catalog, accounts: undefined };
  assert.equal(planTaskProblem(reuse, loading), undefined);
  assert.match(planTaskProblem(fresh, loading) ?? "", /等待账号模型目录/);
  catalog.refresh = { ...catalog.refresh, blocked: true, pending: true, phase: "refreshing" };
  assert.equal(planTaskProblem(reuse, catalog), undefined);
  assert.equal((await approve([reuse, { ...fresh, key: "other" }])).ok, false);
  assert.equal((await approve([reuse])).ok, true);
  assert.deepEqual(approvals, [{ task: "original" }, { task: "original" }]);
  assert.equal(creates.length, 0);
});

test("explicit empty efforts allow clearing a worker override in Work and plan approval without changing the template", async () => {
  const info = plugin("codex", ["demo-a"], { efforts: ["high"] });
  const login = quota("codex", "acct", [modelInfo("demo-a", { efforts: [] })], { models_known: true });
  const worker = agent("original", "codex", "demo-a", { config: { account: "acct", effort: "high" } });
  const planner = agent("planner", "codex", "demo-a", { config: { account: "acct" } });
  const view = catalogForAgent(info, worker, "acct", [login])!;
  const clear = emptyEffortClearChoice(view.reasoning, worker.model, "high");
  assert.deepEqual(clear, { model: "demo-a", effort: "" });
  assert.equal(emptyEffortClearChoice(view.reasoning, worker.model, ""), undefined);
  assert.equal(emptyEffortClearChoice(info, worker.model, "high"), undefined);
  const writes: CreateAgentRequest[] = [];
  const common = {
    readSources: () => sources([info], [login]),
    createAgent: async (req: CreateAgentRequest) => {
      writes.push(req);
      return agentFromRequest("new-worker", req);
    },
    applyPermission: async () => assert.fail("must not change the original worker"),
  };
  for (const override of [undefined, clear]) {
    const work = await submitWorkSequence({
      ...common, where: "/repo", pluginChecks: () => ["codex"],
      lead: { kind: "session", agent: planner }, chosenWorker: worker, workerOverride: override,
      findReuse: () => undefined,
      setModel: async () => assert.fail("must not switch the original worker"),
      createRun: async (args) => { assert.equal(args.worker.id, "new-worker"); return { id: "run" }; },
    });
    const approval = await approvePlanSequence({
      ...common, repo: "/repo",
      tasks: [{ key: "task", pick: "agent:original", template: worker, override, permission: null }],
      findAgentById: () => worker,
      approveRun: async (assigned) => {
        assert.deepEqual(assigned, { task: "new-worker" });
        return {} as RunDetail;
      },
    });
    for (const result of [work, approval]) {
      assert.equal(result.ok, !!override);
      if (!result.ok) assert.match(result.error, /high.*清除/);
    }
    assert.equal(writes.length, override ? 2 : 0);
    assert.deepEqual(worker.config, { account: "acct", effort: "high" });
  }
  for (const req of writes) {
    assert.equal(req.model, "demo-a");
    assert.deepEqual(req.config, { account: "acct" });
  }
  // A task explicitly continuing the conversation has no new choice to clear.
  const reuse = await approvePlanSequence({
    ...common, repo: "/repo",
    tasks: [{ key: "task", pick: "agent:original", template: worker, reuseSession: true, permission: null }],
    findAgentById: () => worker,
    approveRun: async (assigned) => {
      assert.deepEqual(assigned, { task: "original" });
      return {} as RunDetail;
    },
  });
  assert.equal(reuse.ok, true);
  assert.equal(writes.length, 2);
  assert.deepEqual(worker.config, { account: "acct", effort: "high" });
});

test("a delayed imported Work revalidates the reviewer before creating it or the run", async () => {
  const codexPlugin = plugin("codex", ["demo-a"], { model_revision: "rev-1", model_details: [modelInfo("demo-a")] });
  const claudePlugin = plugin("claude", ["demo-c"], { model_revision: "rev-1", model_details: [modelInfo("demo-c")] });
  const codexAccount = quota("codex", "acct", [modelInfo("demo-a")], { models_known: true, model_revision: "rev-1" });
  const claudeAccount = quota("claude", "cacct", [modelInfo("demo-c")], { models_known: true, model_revision: "rev-1" });
  const imported = agent("imported", "codex", "demo-a", { config: { account: "acct" } });
  let claudeNow = claudePlugin;
  let claudeQuotaNow = claudeAccount;

  const scenario = async (duringWorker: () => void) => {
    claudeNow = claudePlugin;
    claudeQuotaNow = claudeAccount;
    resetCatalogRefreshForTest();
    applyVendorCatalogStatus({
      model_overlays_v1: [
        { name: "codex", refresh: "ready", status: { revision: "rev-1" } },
        { name: "claude", refresh: "ready", status: { revision: "rev-1" } },
      ],
    });
    const calls: CreateAgentRequest[] = [];
    const started = deferred<void>();
    const gate = deferred<void>();
    const task = submitWorkSequence({
      where: "/repo",
      node: "",
      readSources: () => sources([codexPlugin, claudeNow], [codexAccount, claudeQuotaNow]),
      pluginChecks: () =>
        workVendorPlugins({
          importedPlugin: "codex",
          workerTemplateChosen: false,
          workerPlugin: "codex",
          workerOverride: false,
          reviewerModelPlugin: "claude",
        }),
      lead: { kind: "imported", plugin: "codex", import: async () => imported },
      reviewer: { kind: "model", choice: { plugin: "claude", model: "demo-c", account: "cacct" } },
      findReuse: () => undefined,
      createAgent: async (req) => {
        calls.push(req);
        if (req.role === "worker") {
          started.resolve();
          await gate.promise;
        }
        return agentFromRequest(`${req.role ?? "agent"}-${calls.length}`, req);
      },
      setModel: async () => {
        throw new Error("unexpected setModel");
      },
      applyPermission: async () => {
        throw new Error("unexpected permission write");
      },
      createRun: async () => {
        throw new Error("unexpected createRun");
      },
    });
    await started.promise;
    duringWorker();
    gate.resolve();
    return { outcome: await task, calls };
  };

  // Reviewer vendor starts a pending re-read while the worker create is in flight.
  {
    const { outcome, calls } = await scenario(() => {
      applyVendorCatalogStatus({
        model_overlays_v1: [
          { name: "codex", refresh: "ready", status: { revision: "rev-1" } },
          { name: "claude", refresh: "pending", status: { revision: "rev-1" } },
        ],
      });
    });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outcome.error, /尚未完成/);
      assert.match(outcome.error, /重新选择审核模型/);
      assert.equal(outcome.stage, "reviewer");
    }
    assert.deepEqual(calls.map((req) => req.role), ["worker"]);
  }

  // The reviewer model disappears while the worker create is in flight.
  {
    const { outcome, calls } = await scenario(() => {
      claudeNow = plugin("claude", [], { model_revision: "rev-1", model_details: [] });
      claudeQuotaNow = quota("claude", "cacct", [], { models_known: true, model_revision: "rev-1" });
    });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outcome.error, /没有可用|重新选择审核模型/);
      assert.equal(outcome.stage, "reviewer");
    }
    assert.deepEqual(calls.map((req) => req.role), ["worker"]);
  }
  resetCatalogRefreshForTest();
});

test("a normal Work revalidates the new planner before creating a derived worker or run", async () => {
  const pluginA = plugin("codex", ["demo-a"], { model_revision: "rev-1", model_details: [modelInfo("demo-a")] });
  const accountA = quota("codex", "acct", [modelInfo("demo-a")], { models_known: true, model_revision: "rev-1" });
  // B still offers a cheap sibling worker-a would otherwise pick, but remove demo-a itself.
  const pluginB = plugin("codex", ["demo-mini"], { model_revision: "rev-2", model_details: [modelInfo("demo-mini")] });
  const accountB = quota("codex", "acct", [modelInfo("demo-mini")], { models_known: true, model_revision: "rev-2" });
  let pluginNow = pluginA;
  let accountNow = accountA;
  const calls: CreateAgentRequest[] = [];
  const started = deferred<void>();
  const gate = deferred<void>();
  const task = submitWorkSequence({
    where: "/repo",
    node: "",
    readSources: () => sources([pluginNow], [accountNow]),
    pluginChecks: () =>
      workVendorPlugins({
        leadModelPlugin: "codex",
        workerTemplateChosen: false,
        workerPlugin: "codex",
        workerOverride: false,
      }),
    lead: { kind: "model", choice: { plugin: "codex", model: "demo-a", account: "acct" } },
    findReuse: () => undefined,
    createAgent: async (req) => {
      calls.push(req);
      if (req.role === "planner") {
        started.resolve();
        await gate.promise;
      }
      return agentFromRequest(`${req.role ?? "agent"}-${calls.length}`, req);
    },
    setModel: async () => {
      throw new Error("unexpected setModel");
    },
    applyPermission: async () => {},
    createRun: async () => {
      throw new Error("unexpected createRun");
    },
  });
  await started.promise;
  pluginNow = pluginB;
  accountNow = accountB;
  gate.resolve();
  const outcome = await task;
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.match(outcome.error, /demo-a|重新选择/);
    assert.equal(outcome.stage, "lead");
  }
  assert.deepEqual(calls.map((req) => req.role), ["planner"]);
});

test("a delayed planner validates the final derived worker effort before any worker write", async () => {
  for (const removed of [true, false]) {
    const catalog = (revision: string, efforts: string[]) => {
      const rows = [modelInfo("demo-a"), modelInfo("demo-mini", { efforts })];
      return sources(
        [plugin("codex", ["demo-a", "demo-mini"], { model_revision: revision, model_details: rows })],
        [quota("codex", "acct", rows, { models_known: true, model_revision: revision })],
      );
    };
    let current = catalog("A", ["low", "high"]);
    const calls: CreateAgentRequest[] = [];
    const planner = deferred<void>();
    let runs = 0;
    const task = submitWorkSequence({
      where: "/repo",
      readSources: () => current,
      pluginChecks: () => ["codex"],
      lead: { kind: "model", choice: { plugin: "codex", model: "demo-a", account: "acct" } },
      workerOverride: { model: "demo-mini", effort: "high" },
      findReuse: () => assert.fail("no intermediate template"),
      createAgent: async (request) => {
        calls.push(request);
        if (request.role === "planner") await planner.promise;
        return agentFromRequest(String(request.role), request);
      },
      setModel: async () => assert.fail("unexpected model switch"),
      applyPermission: async () => assert.fail("unexpected permission update"),
      createRun: async ({ worker }) => {
        runs++;
        assert.equal(worker.id, "worker");
        return { id: "run" };
      },
    });
    assert.deepEqual(calls.map((request) => request.role), ["planner"]);
    current = catalog("B", removed ? ["low"] : ["low", "high"]);
    planner.resolve();
    const result = await task;
    assert.equal(result.ok, !removed);
    assert.equal(runs, removed ? 0 : 1);
    if (!result.ok) {
      assert.equal(result.stage, "worker");
      assert.match(result.error, /high.*重新选择/);
      assert.deepEqual(calls.map((request) => request.role), ["planner"]);
    } else {
      assert.deepEqual(calls.map((request) => request.role), ["planner", "worker"]);
      assert.equal(calls[1].model, "demo-mini");
      assert.deepEqual(calls[1].config, { account: "acct", effort: "high" });
    }
  }
});

test("a Work with a valid planner, derived worker and reviewer creates each once and starts one run", async () => {
  const codexPlugin = plugin("codex", ["demo-a"], {
    model_revision: "rev-1",
    efforts: ["low", "high"],
    model_details: [modelInfo("demo-a", { efforts: ["low", "high"] })],
  });
  const claudePlugin = plugin("claude", ["demo-c"], { model_revision: "rev-1", model_details: [modelInfo("demo-c")] });
  const codexAccount = quota("codex", "acct", [modelInfo("demo-a", { efforts: ["low", "high"] })], {
    models_known: true,
    model_revision: "rev-1",
  });
  const claudeAccount = quota("claude", "cacct", [modelInfo("demo-c")], { models_known: true, model_revision: "rev-1" });
  const calls: CreateAgentRequest[] = [];
  const runs: { planner: Agent; worker: Agent; reviewer?: Agent }[] = [];
  const outcome = await submitWorkSequence({
    where: "/repo",
    node: "",
    readSources: () => sources([codexPlugin, claudePlugin], [codexAccount, claudeAccount]),
    pluginChecks: () =>
      workVendorPlugins({
        leadModelPlugin: "codex",
        workerTemplateChosen: false,
        workerPlugin: "codex",
        workerOverride: false,
        reviewerModelPlugin: "claude",
      }),
    lead: { kind: "model", choice: { plugin: "codex", model: "demo-a", account: "acct" }, effort: "high" },
    reviewer: { kind: "model", choice: { plugin: "claude", model: "demo-c", account: "cacct" } },
    findReuse: () => undefined,
    createAgent: async (req) => {
      calls.push(req);
      return agentFromRequest(`${req.role ?? "agent"}-${calls.length}`, req);
    },
    setModel: async () => {
      throw new Error("unexpected setModel");
    },
    applyPermission: async () => {},
    createRun: async (args) => {
      runs.push(args);
      return { id: "run-1" };
    },
  });
  assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
  assert.deepEqual(calls.map((req) => req.role), ["planner", "worker", "reviewer"]);
  assert.equal((calls[0].config as Record<string, unknown>).effort, "high");
  assert.equal((calls[0].config as Record<string, unknown>).account, "acct");
  assert.equal(calls[1].model, "demo-a");
  assert.equal(calls[2].model, "demo-c");
  assert.equal(runs.length, 1);
  assert.equal(runs[0].planner.id, "planner-1");
  assert.equal(runs[0].worker.id, "worker-2");
  assert.equal(runs[0].reviewer?.id, "reviewer-3");
});

test("plan approval revalidates before the next worker create and before approving the run", async () => {
  const pluginA = plugin("codex", ["demo-a", "demo-b"], {
    model_revision: "rev-1",
    model_details: [modelInfo("demo-a"), modelInfo("demo-b")],
  });
  const accountA = quota("codex", "acct", [modelInfo("demo-a"), modelInfo("demo-b")], {
    models_known: true,
    model_revision: "rev-1",
  });
  let pluginNow = pluginA;
  let accountNow = accountA;
  const tasks: PlanTaskInput[] = [
    { key: "a", pick: modelPickValue("codex", "demo-a", "acct", ""), permission: null },
    { key: "b", pick: modelPickValue("codex", "demo-b", "acct", ""), permission: null },
  ];
  const calls: CreateAgentRequest[] = [];
  const approvals: Record<string, string | null>[] = [];
  const started = deferred<void>();
  const gate = deferred<void>();
  const pending = approvePlanSequence({
    repo: "/repo",
    node: "",
    readSources: () => sources([pluginNow], [accountNow]),
    tasks,
    findAgentById: () => undefined,
    createAgent: async (req) => {
      calls.push(req);
      if (calls.length === 1) {
        started.resolve();
        await gate.promise;
      }
      return agentFromRequest(`w-${calls.length}`, req);
    },
    applyPermission: async () => {},
    approveRun: async (assignees) => {
      approvals.push(assignees);
      return { id: "run-1" } as unknown as RunDetail;
    },
  });
  await started.promise;
  pluginNow = plugin("codex", ["demo-a"], { model_revision: "rev-2", model_details: [modelInfo("demo-a")] });
  accountNow = quota("codex", "acct", [modelInfo("demo-a")], { models_known: true, model_revision: "rev-2" });
  gate.resolve();
  const outcome = await pending;
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.match(outcome.error, /demo-b|重新选择/);
  assert.equal(calls.length, 1);
  assert.equal(approvals.length, 0);
});

test("plan approval creates each new worker once and approves with the created assignees", async () => {
  const codexPlugin = plugin("codex", ["demo-a", "demo-b"], {
    model_revision: "rev-1",
    model_details: [modelInfo("demo-a"), modelInfo("demo-b")],
  });
  const codexAccount = quota("codex", "acct", [modelInfo("demo-a"), modelInfo("demo-b")], {
    models_known: true,
    model_revision: "rev-1",
  });
  const tasks: PlanTaskInput[] = [
    { key: "a", pick: modelPickValue("codex", "demo-a", "acct", ""), permission: null },
    { key: "b", pick: modelPickValue("codex", "demo-b", "acct", ""), permission: null },
  ];
  const calls: CreateAgentRequest[] = [];
  const approvals: Record<string, string | null>[] = [];
  const outcome = await approvePlanSequence({
    repo: "/repo",
    node: "",
    readSources: () => sources([codexPlugin], [codexAccount]),
    tasks,
    findAgentById: () => undefined,
    createAgent: async (req) => {
      calls.push(req);
      return agentFromRequest(`w-${calls.length}`, req);
    },
    applyPermission: async () => {},
    approveRun: async (assignees) => {
      approvals.push(assignees);
      return { id: "run-1" } as unknown as RunDetail;
    },
  });
  assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
  assert.deepEqual(calls.map((req) => req.model), ["demo-a", "demo-b"]);
  assert.deepEqual(approvals, [{ a: "w-1", b: "w-2" }]);
});

test("Home @ candidate success clears only the submitted snapshot and a 409 keeps the draft", async () => {
  const info = plugin("codex", ["demo-a", "demo-b"], {
    model_revision: "rev-1",
    models: ["demo-a", "demo-b"],
    all_models: ["demo-a", "demo-b"],
    model_details: [
      modelInfo("demo-a", { efforts: ["low", "high"] }),
      modelInfo("demo-b", { efforts: ["medium"] }),
    ],
  });
  const acct = quota("codex", "acct", [modelInfo("demo-a", { efforts: ["low", "high"] }), modelInfo("demo-b")], {
    models_known: true,
    model_revision: "rev-1",
  });
  const view = catalogForAgent(info, { name: "", plugin: "codex", node: "" }, "acct", [acct], { accountsLoaded: true })!;
  const hit: PendingModelHit = {
    plugin: "codex",
    account: "acct",
    model: view.models[0],
    rank: 0,
    index: 0,
    scope: modelCandidateScope(view),
  };
  const source = "@demo-a 请帮我看看";
  const choices = { query: "@demo", hits: [hit], source, leading: { rest: "请帮我看看" } };
  const file = (key: number) => ({ key, name: `f${key}.png`, mime: "image/png", data: "AA", size: 1 });
  const ref = (agentId: string) => ({ agentId, name: agentId, mode: "summary" });
  const snapshot = captureDraft(source, [file(1)], [ref("old")]);
  let live = snapshot;
  const creates: unknown[] = [];
  const sent = await runHomeLeadingCandidate({
    choices,
    draft: source,
    hit,
    currentView: view,
    snapshot,
    readCurrent: () => live,
    create: async (choice, text) => {
      creates.push([choice, text]);
      // The person writes the next draft and attaches another file while createAgent runs.
      live = captureDraft("@demo-a 请帮我看看 下一段", [file(1), file(2)], [...snapshot.refs, ref("new")]);
      return { ok: true };
    },
  });
  assert.equal(sent.outcome, "sent");
  assert.equal(creates.length, 1);
  assert.deepEqual(creates[0], [{ plugin: "codex", account: "acct", model: "demo-a" }, "请帮我看看"]);
  assert.equal(sent.draft, "@demo-a 请帮我看看 下一段");
  assert.deepEqual(sent.retained, {
    text: "@demo-a 请帮我看看 下一段",
    files: [file(2)],
    refs: [ref("new")],
    textCleared: false,
    removedFileKeys: [1],
    removedRefs: [snapshot.refs[0]],
  });

  // Cycling mode and removing/re-adding the same session both create new instances.
  for (const edited of [{ ...snapshot.refs[0], mode: "full" }, ref("old")]) {
    live = snapshot;
    const pending = deferred<{ ok: boolean }>();
    const send = runHomeLeadingCandidate({
      choices, draft: source, hit, currentView: view, snapshot,
      readCurrent: () => live,
      create: () => pending.promise,
    });
    live = captureDraft("下一段", [], [edited]);
    pending.resolve({ ok: true });
    const result = await send;
    assert.equal(result.outcome, "sent");
    assert.equal(result.draft, "下一段");
    assert.ok(result.retained);
    assert.deepEqual(result.retained.removedRefs, []);
    assert.equal(result.retained.refs[0], edited);
  }

  // Unchanged draft: the submitted text/files/refs are cleared once.
  let unchangedCreates = 0;
  const unchangedLive = {
    text: source,
    files: [file(1)],
    refs: [ref("old")],
  };
  const cleared = await runHomeLeadingCandidate({
    choices,
    draft: source,
    hit,
    currentView: view,
    snapshot: unchangedLive,
    readCurrent: () => unchangedLive,
    create: async () => {
      unchangedCreates++;
      return { ok: true };
    },
  });
  assert.equal(unchangedCreates, 1);
  assert.equal(cleared.outcome, "sent");
  assert.equal(cleared.draft, "");
  assert.deepEqual(cleared.retained, {
    text: "",
    files: [],
    refs: [],
    textCleared: true,
    removedFileKeys: [1],
    removedRefs: [unchangedLive.refs[0]],
  });

  // 409 (failed creation) keeps the original draft and performs exactly one create attempt.
  let attempts = 0;
  const failed = await runHomeLeadingCandidate({
    choices,
    draft: source,
    hit,
    currentView: view,
    snapshot,
    readCurrent: () => snapshot,
    create: async () => {
      attempts++;
      return { ok: false, error: selectionActionError("session is held by another run", 409) };
    },
  });
  assert.equal(attempts, 1);
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.draft, source);
  assert.equal("retained" in failed, false);
  if (failed.outcome === "failed") assert.match(failed.error ?? "", /重新选择/);
});

test("SessionComposer /model switch keeps edits typed while setModel is in flight and on failure", async () => {
  const updated = agent("a1", "codex", "demo-a");

  // Delayed success: a draft edited during the request is kept; the switch runs once.
  {
    let draft = "/model demo-a";
    const gate = deferred<void>();
    let runs = 0;
    const pending = runSessionModelSwitch({
      readDraft: () => draft,
      source: "/model demo-a",
      prepare: () => ({
        run: async () => {
          runs++;
          await gate.promise;
          return updated;
        },
      }),
    });
    draft = "/model demo-a 下一段";
    gate.resolve();
    const outcome = await pending;
    assert.equal(runs, 1);
    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      assert.equal(outcome.draftCleared, false);
      assert.equal(outcome.draft, "/model demo-a 下一段");
      assert.equal(outcome.updated, updated);
    }
  }

  // Unchanged draft is cleared after success.
  {
    let draft = "/model demo-a";
    let runs = 0;
    const outcome = await runSessionModelSwitch({
      readDraft: () => draft,
      source: "/model demo-a",
      prepare: () => ({
        run: async () => {
          runs++;
          return updated;
        },
      }),
    });
    assert.equal(runs, 1);
    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      assert.equal(outcome.draftCleared, true);
      assert.equal(outcome.draft, "");
    }
    draft = "";
  }

  // A 409 failure preserves the draft and reports its cause.
  {
    const draft = "/model demo-a";
    let runs = 0;
    const cause = Object.assign(new Error("session is held by another run"), { status: 409 });
    const outcome = await runSessionModelSwitch({
      readDraft: () => draft,
      source: "/model demo-a",
      prepare: () => ({
        run: async () => {
          runs++;
          throw cause;
        },
      }),
    });
    assert.equal(runs, 1);
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.equal(outcome.draft, draft);
      assert.equal(outcome.cause, cause);
    }
  }

  // Editing before the request rejects without calling prepare or setModel.
  {
    const draft = "/model demo-b";
    let prepared = 0;
    let staleClears = 0;
    const outcome = await runSessionModelSwitch({
      readDraft: () => draft,
      source: "/model demo-a",
      prepare: () => {
        prepared++;
        return { run: async () => updated };
      },
      onStale: () => staleClears++,
    });
    assert.equal(prepared, 0);
    assert.equal(staleClears, 1);
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.equal(outcome.stale, true);
      assert.match(outcome.error, /草稿已修改/);
      assert.equal(outcome.draft, draft);
    }
  }
});

test("a task reviewer stays bound to the selected node, login and effort", () => {
  const pick = { kind: "model", plugin: "codex", account: "team", model: "demo", effort: "high" } as const;
  const info = plugin("codex", ["demo"], { efforts_by_model: { demo: ["low", "high"] } });
  const local = quota("codex", "team", [modelInfo("demo")]);
  const remote = { ...local, node: "node-2", models: [modelInfo("demo", { efforts: ["high"] })] };
  const catalog = sources([info], [local, remote], "node-2");
  assert.equal(planReviewerProblem(pick, catalog), undefined);
  assert.match(planReviewerProblem(pick, { ...catalog, accounts: [local] }) ?? "", /team/);
  assert.match(planReviewerProblem(pick, { ...catalog, accounts: [{ ...remote, status: { ...remote.status, logged_in: false } }] }) ?? "", /不可用/);
  assert.match(planReviewerProblem({ ...pick, effort: "low" }, catalog) ?? "", /low/);
});

test("a stale worker response cannot create a task reviewer after the catalog changes", async () => {
  const info = plugin("codex", ["a", "b"]);
  const catalog = sources([info], [quota("codex", "team", [modelInfo("a"), modelInfo("b")], { models_known: true })]);
  const result = await approvePlanSequence({
    repo: "/repo", readSources: () => catalog,
    tasks: [{ key: "one", pick: modelPickValue("codex", "a", "team", ""), permission: null }],
    reviewers: {
      choices: { one: { kind: "model", plugin: "codex", account: "team", model: "b" } },
      create: async () => assert.fail("reviewer removed"),
    },
    findAgentById: () => undefined,
    createAgent: async (req) => {
      catalog.accounts = [quota("codex", "team", [modelInfo("a")], { models_known: true })];
      return agentFromRequest("worker", req);
    },
    applyPermission: async () => assert.fail("stale reviewer"),
    approveRun: async () => assert.fail("stale reviewer"),
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /task "one".*b.*重新选择/);
});

test("approval stops if a reviewer login disappears while creating a template", async () => {
  const info = plugin("codex", ["demo"]);
  const catalog = sources([info], [quota("codex", "team", [modelInfo("demo")])]);
  const result = await approvePlanSequence({
    repo: "/repo", readSources: () => catalog,
    tasks: [{ key: "one", pick: "agent:existing", reuseSession: true, permission: null }],
    reviewers: {
      choices: { one: { kind: "model", plugin: "codex", account: "team", model: "demo" } },
      create: async () => { catalog.accounts = []; return "review-template"; },
    },
    findAgentById: () => undefined,
    createAgent: async () => assert.fail("worker reused"),
    applyPermission: async () => assert.fail("stale reviewer"),
    approveRun: async () => assert.fail("stale reviewer"),
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /task "one".*team/);
});

test("approval can reuse sessions, restore defaults and preserve omissions without a catalog", async () => {
  const catalog = { ...sources([], []), accounts: undefined, plugins: undefined };
  const result = await approvePlanSequence({
    repo: "/repo", readSources: () => catalog,
    tasks: ["one", "two", "three"].map((key) => ({ key, pick: "agent:worker", reuseSession: true, permission: null })),
    reviewers: {
      choices: { one: { kind: "session", id: "session-1" }, two: null },
      create: async () => assert.fail("no new reviewer"),
    },
    findAgentById: () => undefined,
    createAgent: async () => assert.fail("worker reused"),
    applyPermission: async () => assert.fail("unexpected permission change"),
    approveRun: async (_, overrides) => {
      assert.deepEqual(overrides, { one: { agent: "session-1", fresh: false }, two: null });
      return {} as RunDetail;
    },
  });
  assert.equal(result.ok, true);
});
