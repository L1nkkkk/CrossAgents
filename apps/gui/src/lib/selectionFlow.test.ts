import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { AccountQuota } from "@bindings/AccountQuota";
import type { PluginInfo } from "@bindings/PluginInfo";
import {
  accountCatalogView,
  catalogForAgent,
  firstOfferedModel,
  modelCandidateScope,
  resetConfirmedModelsForTest,
  resolveModelQuery,
  validateSelection,
} from "./accountCatalog.ts";
import {
  applyVendorCatalogStatus,
  beginVendorCatalogConnection,
  beginVendorStatusRead,
  currentCatalogRefresh,
  publishVendorStatus,
  resetCatalogRefreshForTest,
  vendorStatusResultFromSnapshot,
} from "./catalogSync.ts";
import { resetConnectionScopeForTest } from "./connectionScope.ts";
import {
  confirmLeadingCandidate,
  homeChoicesForDraft,
  runHomeLeadingCandidate,
  type PendingModelHit,
} from "./homeFlow.ts";
import { selectionGateHasReadProblem, selectionGateProblem, type SelectionGateSources } from "./selectionGate.ts";
import { reviewCreationBlocked } from "./workReview.ts";
import { selectionActionError } from "./vendorSources.ts";
import {
  importLeadAndDeriveWorker,
  importedWorkerPlan,
  importedWorkerSelectionProblem,
  workSubmitPreflight,
} from "./workerModels.ts";

beforeEach(() => {
  resetCatalogRefreshForTest();
  resetConfirmedModelsForTest();
  resetConnectionScopeForTest();
});

const plugin = (extra: Partial<PluginInfo> = {}): PluginInfo => ({
  name: "codex",
  models: ["demo-a"],
  all_models: ["demo-a"],
  shown: null,
  models_pinned: false,
  driver: "codex-native",
  capabilities: {} as PluginInfo["capabilities"],
  efforts: ["low", "high"],
  efforts_by_model: {},
  reasoning_mode: "effort_flag",
  ...extra,
});

const quota = (id: string, models: AccountQuota["models"], extra: Partial<AccountQuota> = {}): AccountQuota => ({
  account: {
    id,
    provider: "codex",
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

function sources(
  overrides: Partial<SelectionGateSources> = {},
): SelectionGateSources {
  return {
    plugins: [plugin()],
    accounts: [quota("acct", [{ id: "demo-a", name: "Demo A", description: null, context_window: null }])],
    refresh: currentCatalogRefresh(),
    node: "",
    ...overrides,
  };
}

test("new-selection gate waits for both snapshots in either order, reconnect status and read failures", () => {
  // First connect / reconnect: neither snapshot yet.
  assert.match(selectionGateProblem(sources({ plugins: undefined, accounts: undefined })) ?? "", /等待模型目录/);
  // Plugins + ready vendor source arrive first; quota is still missing: no selection.
  assert.match(selectionGateProblem(sources({ accounts: undefined })) ?? "", /等待账号模型目录/);
  // Quota arrives before plugins: still no selection.
  assert.match(selectionGateProblem(sources({ plugins: undefined })) ?? "", /等待模型目录/);
  // Both loaded, old Hub without any new revision fields and legacy vendor status: allowed.
  assert.equal(selectionGateProblem(sources(), "codex"), undefined);

  // Reconnect re-confirms the vendor-source terminal state before new selections.
  beginVendorCatalogConnection(1);
  assert.match(selectionGateProblem(sources(), "codex") ?? "", /确认厂商模型状态/);
  const ready = beginVendorStatusRead();
  assert.equal(
    publishVendorStatus(ready, vendorStatusResultFromSnapshot({ model_overlays_v1: [{ name: "codex", refresh: "ready", status: { revision: "rev-1" } }] })),
    true,
  );
  assert.equal(selectionGateProblem(sources(), "codex"), undefined);

  // A temporary read failure blocks with its reason and a retry can recover.
  const failed = sources({ accounts: undefined, quotaError: "hub answered 500" });
  const reason = selectionGateProblem(failed, "codex");
  assert.match(reason ?? "", /账号模型目录读取失败：hub answered 500.*重试/);
  assert.equal(selectionGateHasReadProblem(reason), true);
  assert.equal(selectionGateProblem(sources(), "codex"), undefined);

  // Plugin and account generations must agree; missing revisions stay legacy-compatible.
  const conflicting = sources({
    plugins: [plugin({ model_revision: "rev-2" })],
    accounts: [quota("acct", [], { model_revision: "rev-1" })],
  });
  assert.match(selectionGateProblem(conflicting, "codex") ?? "", /版本不一致/);
  assert.equal(selectionGateHasReadProblem(selectionGateProblem(conflicting, "codex")), true);
  const matching = sources({
    plugins: [plugin({ model_revision: "rev-2" })],
    accounts: [quota("acct", [], { model_revision: "rev-2" })],
  });
  assert.equal(selectionGateProblem(matching, "codex"), undefined);
});

test("chat start, new review and explicit model switch use the same gate for every response order", () => {
  // Plugins + ready source first, quota still in flight: the chat default choice and `/model`
  // resolution cannot start, and creating a new review session is blocked; an existing review
  // session stays available on its own path.
  const waiting = selectionGateProblem(sources({ accounts: undefined }), "codex");
  assert.match(waiting ?? "", /等待账号模型目录/);
  assert.equal(reviewCreationBlocked({ kind: "model", plugin: "codex", model: "demo-a" }, !!waiting), true);
  assert.equal(reviewCreationBlocked({ kind: "session", id: "existing" }, !!waiting), false);
  // Quota first, plugins still in flight: also blocked.
  assert.match(selectionGateProblem(sources({ plugins: undefined }), "codex") ?? "", /等待模型目录/);
  // A failed plugin read blocks too and offers a retry reason.
  const readFailure = selectionGateProblem(sources({ pluginsError: "hub answered 502" }), "codex");
  assert.match(readFailure ?? "", /模型目录刷新失败：hub answered 502/);
  assert.equal(selectionGateHasReadProblem(readFailure), true);
  // Once quotas arrive known empty, the model switch / chat default remains empty, not aggregate.
  const info = plugin({ models: ["demo-a"], all_models: ["demo-a"] });
  const empty = quota("acct", [], { models_known: true });
  assert.equal(firstOfferedModel([info], [empty], ""), undefined);
  const view = catalogForAgent(info, { name: "", plugin: "codex", node: "" }, undefined, [empty], { accountsLoaded: true })!;
  assert.equal(resolveModelQuery(view, "demo-a").kind, "none");
  assert.equal(validateSelection(view, "demo-a")?.code, "empty-catalog");
});

test("a known empty login stays empty and never falls back to the plugin aggregate", () => {
  const info = plugin({ models: ["demo-a"], all_models: ["demo-a"] });
  const empty = quota("empty", [], { models_known: true });
  const full = quota("full", [{ id: "demo-a", name: "Demo A", description: null, context_window: null }], { models_known: true });

  // Snapshot not loaded: the gate blocks, even though the aggregate list would offer demo-a.
  assert.match(selectionGateProblem(sources({ plugins: [info], accounts: undefined }), "codex") ?? "", /等待账号模型目录/);
  // Once the only login is known empty, no model is offered anywhere and neither the chat
  // default nor `/model` resolves to the plugin aggregate.
  const offered = firstOfferedModel([info], [empty], "");
  assert.equal(offered, undefined);
  const view = catalogForAgent(info, { plugin: "codex", node: "" }, undefined, [empty], { accountsLoaded: true })!;
  assert.deepEqual(view.models, []);
  assert.equal(view.known, true);
  assert.equal(validateSelection(view, "demo-a")?.code, "empty-catalog");
  assert.equal(resolveModelQuery(view, "demo-a").kind, "none");
  assert.equal(selectionGateProblem(sources({ plugins: [info], accounts: [empty] }), "codex"), undefined);

  // With two logins, one empty and one offering demo-a, only the non-empty login is offered;
  // the empty login's own view remains empty.
  assert.deepEqual(firstOfferedModel([info], [empty, full], ""), { plugin: "codex", model: "demo-a", account: "full" });
  const emptyView = accountCatalogView(info, empty)!;
  assert.deepEqual(emptyView.models, []);
});

test("Work preflight blocks pending/failed vendor re-reads before import and respects the known empty login", () => {
  const info = plugin({ model_revision: "rev-1" });
  const acct = quota("acct", [{ id: "demo-a", name: "Demo A", description: null, context_window: null }], {
    models_known: true,
    model_revision: "rev-1",
  });
  const base = sources({ plugins: [info], accounts: [acct] });

  applyVendorCatalogStatus({
    model_overlays_v1: [{ name: "codex", refresh: "pending", status: { revision: "rev-1" } }],
  });
  const pending = workSubmitPreflight({
    sources: { ...base, refresh: currentCatalogRefresh() },
    plugins: ["codex"],
    importedLead: { plugin: "codex", model: "demo-a", account: "acct" },
    node: "",
  });
  assert.equal(pending.ok, false);
  assert.match(pending.error ?? "", /尚未完成/);

  applyVendorCatalogStatus({
    model_overlays_v1: [{ name: "codex", refresh: "failed", refresh_error: "signed out", status: { revision: "rev-1" } }],
  });
  const failed = workSubmitPreflight({
    sources: { ...base, refresh: currentCatalogRefresh() },
    plugins: ["codex"],
    importedLead: { plugin: "codex", model: "demo-a", account: "acct" },
    node: "",
  });
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /signed out/);

  // Same-generation failed → ready recovers and the derived worker plan is accepted.
  applyVendorCatalogStatus({
    model_overlays_v1: [{ name: "codex", refresh: "ready", status: { revision: "rev-1" } }],
  });
  const recovered = workSubmitPreflight({
    sources: { ...base, refresh: currentCatalogRefresh() },
    plugins: ["codex"],
    importedLead: { plugin: "codex", model: "demo-a", account: "acct" },
    node: "",
  });
  assert.equal(recovered.ok, true, recovered.error);

  // A known empty login yields no derived executor.
  const empty = sources({ plugins: [info], accounts: [quota("acct", [], { models_known: true, model_revision: "rev-1" })] });
  const emptyPlan = importedWorkerPlan({ plugin: "codex", model: "demo-a", account: "acct" }, [info], empty.accounts ?? [], "");
  assert.equal(emptyPlan.problem?.code, "empty-catalog");
  const emptyProblem = importedWorkerSelectionProblem({
    lead: { plugin: "codex", model: "demo-a", account: "acct" },
    plugins: [info],
    accounts: empty.accounts ?? [],
    node: "",
  });
  assert.equal(emptyProblem?.code, "empty-catalog");
  const emptyPreflight = workSubmitPreflight({
    sources: { ...empty, refresh: currentCatalogRefresh() },
    plugins: ["codex"],
    importedLead: { plugin: "codex", model: "demo-a", account: "acct" },
    node: "",
  });
  assert.equal(emptyPreflight.ok, false);
  assert.match(emptyPreflight.error ?? "", /没有可派生的执行者模型/);
});

test("an imported Work revalidates the derived executor against the actual login and catalog after the async import", async () => {
  applyVendorCatalogStatus({
    model_overlays_v1: [{ name: "codex", refresh: "ready", status: { revision: "rev-1" } }],
  });
  const pluginA = plugin({
    model_revision: "rev-1",
    models: ["demo-a"],
    all_models: ["demo-a"],
    model_details: [{ id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: ["low", "high"] }],
  });
  const accountA = quota("acct", [{ id: "demo-a", name: "Demo A", description: null, context_window: null }], {
    models_known: true,
    model_revision: "rev-1",
  });
  const snapshotsA = sources({ plugins: [pluginA], accounts: [accountA] });

  // Catalog switches to B while the import is still awaiting: demo-a removed, demo-b only.
  let current = snapshotsA;
  applyVendorCatalogStatus({
    model_overlays_v1: [{ name: "codex", refresh: "ready", status: { revision: "rev-2" } }],
  });
  const pluginB = plugin({
    model_revision: "rev-2",
    models: ["demo-b"],
    all_models: ["demo-b"],
    model_details: [{ id: "demo-b", name: "Demo B", description: null, context_window: null }],
  });
  const accountB = quota("acct", [{ id: "demo-b", name: "Demo B", description: null, context_window: null }], {
    models_known: true,
    model_revision: "rev-2",
  });
  const snapshotsB = sources({ plugins: [pluginB], accounts: [accountB] });

  let releaseImport!: () => void;
  const importGate = new Promise<void>((resolve) => {
    releaseImport = resolve;
  });
  const run = importLeadAndDeriveWorker({
    importLead: async () => {
      await importGate;
      return {
        name: "lead-imported",
        plugin: "codex",
        model: "demo-a",
        config: { account: "acct" },
      };
    },
    readSources: () => ({ ...current, refresh: currentCatalogRefresh() }),
    node: "",
  });
  // Pre-import the derived plan is valid in A.
  assert.ok(importedWorkerPlan({ plugin: "codex", model: "demo-a", account: "acct" }, [pluginA], [accountA], "").plan);
  assert.equal(
    workSubmitPreflight({
      sources: snapshotsA,
      plugins: ["codex"],
      importedLead: { plugin: "codex", model: "demo-a", account: "acct" },
      node: "",
    }).ok,
    true,
  );
  current = snapshotsB;
  releaseImport();
  const afterSwitch = await run;
  assert.equal(afterSwitch.ok, false);
  if (!afterSwitch.ok) {
    assert.match(afterSwitch.error, /demo-a|已不可用|移除/);
  }
  // Nothing derived after the failed recheck is handed to the caller as a create plan.
  assert.equal("plan" in afterSwitch, false);

  // When the catalog after import offers a derived model for the actual imported login (which
  // differs from the importable candidate's account), the plan uses that login's catalog.
  const accountB2 = quota("acct-2", [{ id: "demo-b", name: "Demo B", description: null, context_window: null }], {
    models_known: true,
    model_revision: "rev-2",
  });
  const snapshotsB2 = sources({ plugins: [pluginB], accounts: [accountB, accountB2] });
  let current2 = snapshotsA;
  const run2 = importLeadAndDeriveWorker({
    importLead: async () => {
      await Promise.resolve();
      return { name: "lead-imported", plugin: "codex", model: "demo-b", config: { account: "acct-2" } };
    },
    readSources: () => ({ ...current2, refresh: currentCatalogRefresh() }),
    pluginChecks: () => ["codex"],
    node: "",
  });
  current2 = snapshotsB2;
  const switched = await run2;
  assert.equal(switched.ok, true, switched.ok ? "" : switched.error);
  if (switched.ok) {
    assert.equal(switched.plan?.worker.model, "demo-b");
    assert.equal(switched.plan?.worker.account, "acct-2");
    assert.equal(switched.lead.name, "lead-imported");
  }

  // An import whose re-read fails after the await is also refused with its reason.
  const failedSource = importLeadAndDeriveWorker({
    importLead: async () => ({ name: "lead-imported", plugin: "codex", model: "demo-a", config: { account: "acct" } }),
    readSources: () => ({ ...snapshotsA, accounts: undefined, quotaError: "hub answered 500", refresh: currentCatalogRefresh() }),
    node: "",
  });
  const failedResult = await failedSource;
  assert.equal(failedResult.ok, false);
  if (!failedResult.ok) assert.match(failedResult.error, /账号模型目录读取失败：hub answered 500/);
});

test("Home @ candidates are bound to the triggering draft; editing rejects them and 409 keeps the draft", async () => {
  const info = plugin({
    model_revision: "rev-1",
    models: ["demo-a", "demo-b"],
    all_models: ["demo-a", "demo-b"],
    model_details: [
      { id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: ["low", "high"] },
      { id: "demo-b", name: "Demo B", description: null, context_window: null, efforts: ["medium"] },
    ],
  });
  const acct = quota("acct", [
    { id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: ["low", "high"] },
    { id: "demo-b", name: "Demo B", description: null, context_window: null, efforts: ["medium"] },
  ], { models_known: true, model_revision: "rev-1" });
  const view = catalogForAgent(info, { name: "", plugin: "codex", node: "" }, "acct", [acct], { accountsLoaded: true })!;
  const hit: PendingModelHit = {
    plugin: "codex",
    account: "acct",
    model: view.models[0],
    rank: 0,
    index: 0,
    scope: modelCandidateScope(view),
  };
  const source = "@demo alias 请帮我看看";
  const choices = {
    query: "@demo",
    hits: [hit],
    source,
    leading: { rest: "请帮我看看" },
  };

  // Same draft confirms the exact real ID and rest text.
  const confirmed = confirmLeadingCandidate({ choices, draft: source, hit, currentView: view });
  assert.equal(confirmed.ok, true);
  if (confirmed.ok) {
    assert.deepEqual(confirmed.choice, { plugin: "codex", account: "acct", model: "demo-a" });
    assert.equal(confirmed.text, "请帮我看看");
  }

  // Editing the draft (rewriting the body or removing the prefix) invalidates the candidate.
  const editedBody = "@demo alias 请帮我看看日志";
  const removedPrefix = "请帮我看看";
  assert.equal(homeChoicesForDraft(choices, editedBody), undefined);
  assert.equal(homeChoicesForDraft(choices, removedPrefix), undefined);
  assert.equal(homeChoicesForDraft(choices, source), choices);

  let creates = 0;
  const create = async () => {
    creates++;
    return { ok: true };
  };
  for (const draft of [editedBody, removedPrefix]) {
    const rejected = await runHomeLeadingCandidate({
      choices,
      draft,
      hit,
      currentView: view,
      create,
    });
    assert.equal(rejected.outcome, "rejected");
    assert.equal(rejected.draft, draft);
    if (rejected.outcome === "rejected") assert.match(rejected.error, /草稿已修改/);
  }
  assert.equal(creates, 0);

  // Matching draft runs the create with the real ID and only clears the draft on success.
  const created: unknown[] = [];
  const sent = await runHomeLeadingCandidate({
    choices,
    draft: source,
    hit,
    currentView: view,
    create: async (choice, text) => {
      created.push([choice, text]);
      return { ok: true };
    },
  });
  assert.equal(sent.outcome, "sent");
  assert.equal(sent.draft, "");
  assert.deepEqual(created, [[{ plugin: "codex", account: "acct", model: "demo-a" }, "请帮我看看"]]);

  // Hub 409 (or any failed creation) keeps the exact draft, the candidate and asks to reselect.
  let attempts = 0;
  const failed = await runHomeLeadingCandidate({
    choices,
    draft: source,
    hit,
    currentView: view,
    create: async () => {
      attempts++;
      return { ok: false, error: selectionActionError("session is held by another run", 409) };
    },
  });
  assert.equal(attempts, 1);
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.draft, source);
  if (failed.outcome === "failed") assert.match(failed.error ?? "", /重新选择/);
  // The original candidate still belongs to the unchanged draft; the person can retry/reselect.
  assert.equal(homeChoicesForDraft(choices, failed.draft), choices);

  // A click whose candidate list was already cleared (for example after an edit) also
  // rejects without creating and keeps the draft.
  const cleared = await runHomeLeadingCandidate({
    choices: undefined,
    draft: editedBody,
    hit,
    currentView: view,
    create,
  });
  assert.equal(cleared.outcome, "rejected");
  assert.equal(cleared.draft, editedBody);
  assert.equal(creates, 0);

  // A candidate from an older generation is refused instead of creating on a stale scope.
  const changedView = catalogForAgent(
    plugin({
      model_revision: "rev-2",
      models: ["demo-b"],
      all_models: ["demo-b"],
      model_details: [{ id: "demo-b", name: "Demo B", description: null, context_window: null, efforts: ["medium"] }],
    }),
    { name: "", plugin: "codex", node: "" },
    "acct",
    [quota("acct", [{ id: "demo-b", name: "Demo B", description: null, context_window: null }], {
      models_known: true,
      model_revision: "rev-2",
    })],
    { accountsLoaded: true },
  )!;
  const stale = await runHomeLeadingCandidate({
    choices,
    draft: source,
    hit,
    currentView: changedView,
    create,
  });
  assert.equal(stale.outcome, "rejected");
  assert.equal(stale.draft, source);
  assert.equal(creates, 0);
});
