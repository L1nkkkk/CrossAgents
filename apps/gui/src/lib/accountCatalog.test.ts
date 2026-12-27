import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { AccountQuota } from "@bindings/AccountQuota";
import type { PluginInfo } from "@bindings/PluginInfo";
import {
  accountCatalogView,
  boundModelImage,
  catalogForAgent,
  catalogStamp,
  clearConfirmedModelsStorageForTest,
  continuationImageLimited,
  continuationModel,
  continuationSendBlock,
  effortAfterDefaultPick,
  effortAfterModelPick,
  effortForModelPick,
  findModel,
  loginGroups,
  modelBindingStamp,
  modelCandidateScope,
  modelCapabilitySummary,
  modelSearchText,
  modelSubText,
  nodeKey,
  rememberConfirmedModel,
  resetConfirmedModelsForTest,
  resolveMentionModelQuery,
  resolveModelQuery,
  resolveScopedModelQuery,
  searchModels,
  switchedAgentOverride,
  validateModelCandidate,
  validateSelection,
} from "./accountCatalog.ts";

import { imageRestriction } from "./attachments.ts";
import { resetConnectionScopeForTest, setConnectionScope } from "./connectionScope.ts";

beforeEach(() => resetConfirmedModelsForTest());

const plugin = (extra: Partial<PluginInfo> = {}): PluginInfo => ({
  name: "codex",
  models: ["demo-a", "demo-b"],
  all_models: ["demo-a", "demo-b"],
  shown: null,
  models_pinned: false,
  driver: "codex-native",
  capabilities: {} as PluginInfo["capabilities"],
  efforts: ["low", "medium", "high"],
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

test("甲 reports no efforts and no images; 乙 keeps its same-login report and vendor default", () => {
  const info = plugin({
    model_revision: "rev-1",
    model_details: [
      { id: "demo-a", name: "Demo A", description: null, context_window: 64000, efforts: ["low", "high"], image: true },
      {
        id: "demo-b",
        name: "Demo B",
        description: null,
        context_window: 128000,
        efforts: ["medium"],
        aliases: ["demo-fast"],
        image: true,
      },
    ],
    efforts_by_model: { "demo-a": ["low", "high"] },
  });
  const first = quota("first", [
    {
      id: "demo-a",
      name: "Demo A",
      description: null,
      context_window: 32000,
      efforts: [],
      image: false,
      aliases: ["demo-fast"],
    },
  ], { model_revision: "rev-1", models_known: true });
  const second = quota("second", [
    { id: "demo-a", name: "Demo A", description: null, context_window: null, aliases: ["demo-fast"] },
    { id: "demo-b", name: "Demo B", description: null, context_window: 128000, efforts: ["medium"], image: true },
  ], { model_revision: "rev-1", models_known: true });
  const firstView = accountCatalogView(info, first)!;
  const a1 = findModel(firstView, "demo-a")!;
  assert.deepEqual(a1.efforts, []);
  assert.deepEqual(a1.effortLevels, []);
  assert.equal(a1.image, false);
  assert.equal(a1.contextWindow, 32000);
  assert.deepEqual(a1.aliases, ["demo-fast"]);
  assert.equal(validateSelection(firstView, "demo-a", "high")?.code, "unsupported-effort");
  assert.equal(validateSelection(firstView, "demo-a", "") ?? undefined, undefined);

  const secondView = accountCatalogView(info, second)!;
  const a2 = findModel(secondView, "demo-a")!;
  // 乙 omitted per-model efforts/image/context: the cross-login `model_details` cannot lend
  // them to this login, while the vendor-level default effort list remains a protocol fallback.
  assert.equal(a2.efforts, undefined);
  assert.deepEqual(a2.effortLevels, ["low", "medium", "high"]);
  assert.equal(a2.effortKnown, true);
  assert.equal(a2.contextWindow, undefined);
  assert.equal(a2.image, undefined);
  assert.deepEqual(a2.aliases, ["demo-fast"]);
  assert.deepEqual(secondView.reasoning.efforts_by_model, { "demo-b": ["medium"] });
  const b2 = findModel(secondView, "demo-b")!;
  assert.deepEqual(b2.efforts, ["medium"]);
  assert.equal(b2.image, true);
  assert.equal(b2.contextWindow, 128000);
});

test("a bound login never borrows another login's aggregate efforts, image, context or aliases", () => {
  const info = plugin({
    model_revision: "rev-1",
    efforts: ["low"],
    model_details: [
      { id: "demo-a", name: "Demo A", description: "aggregate", context_window: 64000, efforts: ["high"], image: true, aliases: ["demo-fast"] },
    ],
    efforts_by_model: { "demo-a": ["high"] },
  });
  const noCapabilities = quota("first", [
    { id: "demo-a", name: "Demo A", description: null, context_window: null },
  ], { model_revision: "rev-1", models_known: true });
  const other = quota("second", [
    { id: "demo-a", name: "Demo A", description: "other", context_window: 128000, efforts: ["high"], image: true, aliases: ["demo-fast"] },
  ], { model_revision: "rev-1", models_known: true });
  const view = accountCatalogView(info, noCapabilities)!;
  const model = findModel(view, "demo-a")!;
  assert.equal(model.efforts, undefined);
  assert.deepEqual(model.effortLevels, ["low"]);
  assert.equal(model.effortKnown, true);
  assert.equal(model.image, undefined);
  assert.deepEqual(model.aliases, []);
  assert.equal(model.contextWindow, undefined);
  assert.equal(model.description, undefined);
  assert.equal(validateSelection(view, "demo-fast")?.code, "missing-model");
  assert.equal(validateSelection(view, "demo-a", "high")?.code, "unsupported-effort");
  assert.equal(findModel(accountCatalogView(info, other)!, "demo-a")!.image, true);

  // Explicit same-login reports stay authoritative, including explicit empty efforts/false image.
  const explicit = quota("explicit", [
    { id: "demo-a", name: "Demo A", description: null, context_window: 32000, efforts: [], image: false },
  ], { model_revision: "rev-1", models_known: true });
  const explicitModel = findModel(accountCatalogView(info, explicit)!, "demo-a")!;
  assert.deepEqual(explicitModel.efforts, []);
  assert.deepEqual(explicitModel.effortLevels, []);
  assert.equal(explicitModel.effortKnown, true);
  assert.equal(explicitModel.image, false);
  assert.deepEqual(explicitModel.aliases, []);
  assert.equal(validateSelection(accountCatalogView(info, explicit), "demo-a", "low")?.code, "unsupported-effort");

  // No explicit or vendor default effort report stays unknown (old hub) instead of borrowing.
  const noDefault = plugin({ model_revision: "rev-1", efforts: [], model_details: [{ id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: ["high"], image: true }] });
  const unknownModel = findModel(accountCatalogView(noDefault, quota("first", [{ id: "demo-a", name: "Demo A", description: null, context_window: null }], { model_revision: "rev-1", models_known: true }))!, "demo-a")!;
  assert.equal(unknownModel.effortKnown, false);
  assert.equal(unknownModel.image, undefined);
  assert.equal(unknownModel.efforts, undefined);
});

test("丙 only has demo-old and cannot use the package alias", () => {
  const info = plugin();
  const third = quota("third", [{ id: "demo-old", name: "Demo Old", description: null, context_window: null }], { models_known: true });
  const view = accountCatalogView(info, third)!;
  assert.deepEqual(view.models.map((model) => model.id), ["demo-old"]);
  assert.match(validateSelection(view, "demo-fast")!.reason, /demo-fast.*重新选择/);
  assert.match(validateSelection(view, "demo-a")!.reason, /demo-a.*重新选择/);
  assert.equal(validateSelection(view, "demo-old"), undefined);
});

test("a known empty login stays empty and never falls back to the plugin aggregate", () => {
  const info = plugin();
  const empty = quota("empty", [], { models_known: true, model_revision: "rev-2" });
  const view = accountCatalogView(info, empty)!;
  assert.equal(view.known, true);
  assert.deepEqual(view.models, []);
  assert.equal(validateSelection(view, "demo-a")?.code, "empty-catalog");
  assert.ok(modelCapabilitySummary({ id: "x", name: "X", effortLevels: [], effortKnown: false, aliases: [] }) === "");

  const groups = loginGroups(info, [empty, quota("other", [{ id: "demo-b", name: "Demo B", description: null, context_window: null }], { models_known: true })]);
  assert.deepEqual(groups.map((group) => group.view.models.map((model) => model.id)), [[], ["demo-b"]]);
});

test("old Hubs without new fields keep the old fallback; explicit unknown reports stay unconfirmed", () => {
  const old = plugin();
  const noEvidence = quota("old", []);
  const view = accountCatalogView(old, noEvidence)!;
  assert.equal(view.known, false);
  assert.equal(view.source, "plugin");
  assert.deepEqual(view.models.map((model) => model.id), ["demo-a", "demo-b"]);
  assert.equal(validateSelection(view, "custom-local") ?? undefined, undefined);

  const reported = quota("reported", [{ id: "demo-a", name: "Demo A", description: null, context_window: null }]);
  const oldWithRows = accountCatalogView(old, reported)!;
  assert.equal(oldWithRows.known, false);
  assert.deepEqual(oldWithRows.models.map((model) => model.id), ["demo-a"]);

  const explicitUnknown = accountCatalogView(old, quota("unk", [], { models_known: false }))!;
  assert.equal(explicitUnknown.known, false);
  assert.deepEqual(explicitUnknown.models.map((model) => model.id), ["demo-a", "demo-b"]);
  // Unknown does not claim the package effort list as account support once validated with an
  // explicit unsupported report; the vendor fallback is still shown as a candidate.
  assert.equal(findModel(explicitUnknown, "demo-a")!.effortKnown, true);
});

test("explicit empty efforts suppress the vendor fallback; unknown effort is never invented", () => {
  const noVendor = plugin({ efforts: [] });
  const view = accountCatalogView(noVendor, quota("x", [{ id: "demo-a", name: "", description: null, context_window: null, efforts: [] }], { models_known: true }))!;
  const model = findModel(view, "demo-a")!;
  assert.deepEqual(model.efforts, []);
  assert.deepEqual(model.effortLevels, []);
  assert.equal(model.effortKnown, true);
  assert.match(modelSubText(model), /无推理档位/);
  assert.equal(validateSelection(view, "demo-a", "high")?.code, "unsupported-effort");

  const unknown = accountCatalogView(noVendor, quota("y", [{ id: "demo-a", name: "", description: null, context_window: null }], { models_known: true }))!;
  const unknownModel = findModel(unknown, "demo-a")!;
  assert.equal(unknownModel.efforts, undefined);
  assert.equal(unknownModel.effortKnown, false);
  assert.deepEqual(unknownModel.effortLevels, []);
  // An unconfirmed effort is not declared invalid by the client.
  assert.equal(validateSelection(unknown, "demo-a", "high") ?? undefined, undefined);
});

test("aliases are display/search only and saved IDs never resolve through an alias", () => {
  const info = plugin();
  const view = accountCatalogView(info, quota("a", [
    { id: "demo-a", name: "Demo A", description: "fast model", context_window: null, aliases: ["demo-fast"] },
    { id: "demo-b", name: "Demo B", description: "fast model", context_window: null },
  ], { models_known: true }))!;
  const a = findModel(view, "demo-a")!;
  assert.deepEqual(a.aliases, ["demo-fast"]);
  assert.match(modelSubText(a), /别名 demo-fast/);
  assert.match(modelSearchText(a), /demo-fast/);
  // Only a unique exact real ID runs immediately; aliases are display/search hints and must
  // be confirmed with the displayed real ID.
  assert.deepEqual(resolveModelQuery(view, "demo-a"), { kind: "exact", model: a });
  const alias = resolveModelQuery(view, "demo-fast");
  assert.equal(alias.kind, "choose");
  if (alias.kind === "choose") assert.deepEqual(alias.hits.map((hit) => hit.model.id), ["demo-a"]);
  // Fuzzy, shared descriptions and display names need explicit confirmation.
  for (const query of ["demo", "fast model", "Demo B"]) {
    const resolution = resolveModelQuery(view, query);
    assert.equal(resolution.kind, "choose", query);
    if (resolution.kind === "choose") assert.ok(resolution.hits.length > 0);
  }
  assert.equal(resolveModelQuery(view, "nothing").kind, "none");
  // Saved/validated IDs match the real ID only; the alias is reported missing, not remapped.
  assert.equal(validateSelection(view, "demo-a"), undefined);
  assert.equal(validateSelection(view, "demo-fast")?.code, "missing-model");
  assert.equal(searchModels(view, "demo")[0].model.id, "demo-a");
  // Timeline: a later release moves the alias target; an old saved ID is still a real ID.
  const moved = accountCatalogView(plugin(), quota("a", [
    { id: "demo-b", name: "Demo B", description: null, context_window: null, aliases: ["demo-fast"] },
  ], { models_known: true }))!;
  assert.equal(validateSelection(moved, "demo-a")?.code, "missing-model");
  const movedAlias = resolveModelQuery(moved, "demo-fast");
  assert.equal(movedAlias.kind, "choose");
  if (movedAlias.kind === "choose") assert.equal(movedAlias.hits[0].model.id, "demo-b");
  assert.equal(resolveModelQuery(moved, "demo-b").kind, "exact");
});

test("scoped /model queries require confirmation for fuzzy or multi-login hits and return real IDs", () => {
  const info = plugin();
  const first = accountCatalogView(info, quota("first", [
    { id: "demo-a", name: "Demo A", description: "shared fast model", context_window: null, aliases: ["demo-fast"] },
    { id: "demo-b", name: "Demo B", description: "shared fast model", context_window: null },
  ], { models_known: true }))!;
  const second = accountCatalogView(info, quota("second", [
    { id: "demo-c", name: "Demo C", description: null, context_window: null },
  ], { models_known: true }))!;
  const groups = [
    { plugin: "codex", account: "first", view: first },
    { plugin: "codex", account: "second", view: second },
  ];
  const fuzzy = resolveScopedModelQuery(groups, "demo");
  assert.equal(fuzzy.kind, "choose");
  if (fuzzy.kind === "choose") {
    assert.ok(fuzzy.hits.some((hit) => hit.model.id === "demo-a"));
    assert.ok(fuzzy.hits.some((hit) => hit.model.id === "demo-b"));
    assert.ok(fuzzy.hits.some((hit) => hit.model.id === "demo-c"));
    // Choosing a candidate submits the displayed real ID, never the query text.
    assert.equal(fuzzy.hits[0].model.id.startsWith("demo-"), true);
  }
  assert.equal(resolveScopedModelQuery(groups, "shared fast model").kind, "choose");
  // An alias is a hint: even a single alias hit must be confirmed with its real ID and login.
  const alias = resolveScopedModelQuery(groups, "demo-fast");
  assert.equal(alias.kind, "choose");
  if (alias.kind === "choose") {
    assert.deepEqual(alias.hits.map((hit) => [hit.account, hit.model.id]), [["first", "demo-a"]]);
  }
  assert.equal(resolveScopedModelQuery(groups, "demo-c").kind, "exact");
  // The same real ID on two logins is ambiguous until the login is confirmed.
  const duplicate = [
    { plugin: "codex", account: "first", view: first },
    { plugin: "codex", account: "second", view: accountCatalogView(info, quota("second", [
      { id: "demo-a", name: "Demo A", description: null, context_window: null },
    ], { models_known: true }))! },
  ];
  assert.equal(resolveScopedModelQuery(duplicate, "demo-a").kind, "choose");
  assert.equal(resolveScopedModelQuery(groups, "nothing").kind, "none");
});

test("an explicit new-model pick preserves unknown effort capability and only clears known conflicts", () => {
  const unknown = { effortKnown: false, effortLevels: [] };
  const none = { effortKnown: true, effortLevels: [] };
  const levels = { effortKnown: true, effortLevels: ["low", "high"] };
  assert.equal(effortAfterModelPick("high", unknown), undefined);
  assert.equal(effortAfterModelPick("high", undefined), undefined);
  assert.equal(effortAfterModelPick("high", none), "");
  assert.equal(effortAfterModelPick("high", levels), undefined);
  assert.equal(effortAfterModelPick("medium", levels), "");
  assert.equal(effortAfterModelPick(undefined, none), undefined);
});

test("a settings filter falls back at most to the legal set, and pinned lists stay pinned", () => {
  const filtered = accountCatalogView(
    plugin({ shown: ["hidden-id"] }),
    quota("a", [{ id: "demo-a", name: "Demo A", description: null, context_window: null }], { models_known: true }),
  )!;
  assert.deepEqual(filtered.models.map((model) => model.id), ["demo-a"]);

  const filteredEmpty = accountCatalogView(
    plugin({ shown: ["hidden-id"] }),
    quota("b", [], { models_known: true }),
  )!;
  assert.deepEqual(filteredEmpty.models, []);

  const pinned = accountCatalogView(
    plugin({ models: ["demo-a"], all_models: ["demo-a"], models_pinned: true }),
    quota("c", [{ id: "demo-a", name: "Demo A", description: null, context_window: null }], { models_known: true }),
  )!;
  assert.equal(pinned.source, "pinned");
  assert.deepEqual(pinned.models.map((model) => model.id), ["demo-a"]);
  // Another login's reported ID does not authorize a pinned model for this login.
  const pinnedDenied = accountCatalogView(
    plugin({ models: ["custom"], all_models: ["custom"], models_pinned: true }),
    quota("d", [{ id: "demo-b", name: "Demo B", description: null, context_window: null }], { models_known: true }),
  )!;
  assert.deepEqual(pinnedDenied.models, []);
});

test("a pinned list is filtered by the current login's effective list and keeps pinned order", () => {
  const pinned = plugin({ models: ["A", "B", "custom"], all_models: ["A", "B", "custom"], models_pinned: true });
  const first = quota("first", [
    { id: "A", name: "A", description: null, context_window: null },
    { id: "custom", name: "Custom", description: null, context_window: null },
  ], { models_known: true, model_revision: "rev-1" });
  const second = quota("second", [
    { id: "A", name: "A", description: null, context_window: null },
    { id: "B", name: "B", description: null, context_window: null },
    { id: "custom", name: "Custom", description: null, context_window: null },
  ], { models_known: true, model_revision: "rev-1" });
  const firstView = accountCatalogView(pinned, first)!;
  const secondView = accountCatalogView(pinned, second)!;
  // 甲只返回 A/custom：B is not offered, but the legal custom pin stays in pinned order.
  assert.deepEqual(firstView.models.map((model) => model.id), ["A", "custom"]);
  assert.equal(validateSelection(firstView, "A"), undefined);
  assert.equal(validateSelection(firstView, "B")?.code, "missing-model");
  // 乙 returns A/B/custom: both configured models keep their pinned order.
  assert.deepEqual(secondView.models.map((model) => model.id), ["A", "B", "custom"]);
  const groups = loginGroups(pinned, [first, second], undefined);
  assert.deepEqual(groups.map((group) => group.view.models.map((model) => model.id)), [
    ["A", "custom"],
    ["A", "B", "custom"],
  ]);
});

test("a known account empty set wins over pinned plugin models and non-empty logins never borrow", () => {
  const pinned = plugin({ models: ["demo-a", "custom"], all_models: ["demo-a", "custom"], models_pinned: true });
  const first = quota("first", [{ id: "demo-a", name: "Demo A", description: null, context_window: null }], {
    models_known: true,
    model_revision: "rev-1",
  });
  const empty = quota("empty", [], { models_known: true, model_revision: "rev-1" });
  const second = quota("second", [{ id: "demo-b", name: "Demo B", description: null, context_window: null }], {
    models_known: true,
    model_revision: "rev-1",
  });

  const emptyView = accountCatalogView(pinned, empty)!;
  assert.equal(emptyView.known, true);
  assert.deepEqual(emptyView.models, []);
  assert.equal(validateSelection(emptyView, "demo-a")?.code, "empty-catalog");
  // Chat, switch and review pickers all share this scoped view; 乙 gets no selectable model.
  const groups = loginGroups(pinned, [first, empty], undefined);
  assert.deepEqual(groups.map((group) => group.view.models.map((model) => model.id)), [["demo-a"], []]);
  // A non-empty pinned login keeps only its own effective models in configured order, never
  // another login's pinned list.
  assert.deepEqual(accountCatalogView(pinned, second)!.models.map((model) => model.id), []);

  // For a non-pinned plugin `plugin.models` is the union across logins: 乙 must only see its own
  // model and never borrow 甲's demo-a.
  const aggregate = accountCatalogView(
    plugin({ models: ["demo-a", "demo-b"], all_models: ["demo-a", "demo-b"] }),
    second,
  )!;
  assert.deepEqual(aggregate.models.map((model) => model.id), ["demo-b"]);
  const both = loginGroups(
    plugin({ models: ["demo-a", "demo-b"], all_models: ["demo-a", "demo-b"] }),
    [first, second],
    undefined,
  );
  assert.deepEqual(both.map((group) => group.view.models.map((model) => model.id)), [["demo-a"], ["demo-b"]]);
});

test("continuing an existing conversation survives catalog removal, effort invalidation and refresh locks", () => {
  const before = accountCatalogView(
    plugin({ model_revision: "rev-1", models: ["demo-a", "demo-b"] }),
    quota("work", [{ id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: ["low", "high"] }], {
      models_known: true,
      model_revision: "rev-1",
    }),
  )!;
  const after = accountCatalogView(
    plugin({ model_revision: "rev-2", models: ["demo-b"] }),
    quota("work", [{ id: "demo-b", name: "Demo B", description: null, context_window: null, efforts: [] }], {
      models_known: true,
      model_revision: "rev-2",
    }),
  )!;
  assert.equal(validateSelection(before, "demo-a", "high"), undefined);
  const removed = validateSelection(after, "demo-a", "high");
  assert.equal(removed?.code, "missing-model");
  // The same removed/invalid binding is what the old guard blocked; continuing still returns
  // no block, so send / queue / steer keep the original model and effort without setModel.
  assert.equal(continuationSendBlock({ attachmentProblem: undefined }), undefined);
  // An explicit model image restriction is still enforced for attached images.
  assert.match(continuationSendBlock({ attachmentProblem: "模型不支持图片" }) ?? "", /模型不支持图片/);
});

test("catalog refresh can turn an explicit image restriction on for attached images", () => {
  const before = accountCatalogView(
    plugin({ model_revision: "rev-1" }),
    quota("a", [{ id: "demo-a", name: "Demo A", description: null, context_window: null, image: true }], {
      models_known: true,
      model_revision: "rev-1",
    }),
  )!;
  const after = accountCatalogView(
    plugin({ model_revision: "rev-2" }),
    quota("a", [{ id: "demo-a", name: "Demo A", description: null, context_window: null, image: false }], {
      models_known: true,
      model_revision: "rev-2",
    }),
  )!;
  const attached = [{ name: "shot.png", mime: "image/png" }];
  assert.equal(findModel(before, "demo-a")!.image, true);
  assert.equal(findModel(after, "demo-a")!.image, false);
  assert.equal(imageRestriction(attached, findModel(before, "demo-a")), undefined);
  assert.match(imageRestriction(attached, findModel(after, "demo-a")) ?? "", /不支持图片.*shot\.png/);
  // Pure text has no attachment problem even on the restricted model.
  assert.equal(imageRestriction([{ name: "notes.txt", mime: "text/plain" }], findModel(after, "demo-a")), undefined);
});

test("plugin and account revisions disagree: stale, re-read and refused until refreshed", () => {
  const info = plugin({ model_revision: "rev-2" });
  const oldAccount = quota("a", [{ id: "demo-a", name: "Demo A", description: null, context_window: null }], {
    models_known: true,
    model_revision: "rev-1",
  });
  const stale = accountCatalogView(info, oldAccount)!;
  assert.equal(stale.stale, true);
  assert.equal(validateSelection(stale, "demo-a")?.code, "stale-catalog");
  assert.match(catalogStamp(stale), /rev-2.*rev-1/);

  const same = accountCatalogView(info, { ...oldAccount, model_revision: "rev-2" })!;
  assert.equal(same.stale, false);
  const oldHub = accountCatalogView(plugin(), quota("a", []))!;
  assert.equal(oldHub.stale, false);
});

test("explicit removed logins are invalid; node scoping and agent binding stay together", () => {
  const info = plugin();
  const local = quota("local-login", [{ id: "demo-a", name: "Demo A", description: null, context_window: null }], { models_known: true });
  const remote = quota("remote-login", [{ id: "demo-b", name: "Demo B", description: null, context_window: null }], { models_known: true, node: "node-2" });
  const missing = catalogForAgent(info, { name: "Ada", plugin: "codex", node: undefined }, "gone", [local, remote])!;
  assert.equal(missing.loginMissing, true);
  assert.deepEqual(missing.models, []);
  assert.equal(validateSelection(missing, "demo-a")?.code, "missing-login");

  const localView = catalogForAgent(info, { name: "Ada", plugin: "codex", node: undefined }, undefined, [local, remote])!;
  assert.deepEqual(localView.models.map((model) => model.id), ["demo-a"]);
  const remoteView = catalogForAgent(info, { name: "Ada", plugin: "codex", node: "node-2" }, undefined, [local, remote])!;
  assert.deepEqual(remoteView.models.map((model) => model.id), ["demo-b"]);
  assert.equal(nodeKey(undefined), "local");
  assert.equal(nodeKey("local"), "local");
  assert.equal(nodeKey(" node-2 "), "node-2");

  const named = quota("named", [{ id: "demo-b", name: "Demo B", description: null, context_window: null }], { models_known: true });
  named.agents = ["Ada"];
  const multiple = [local, named];
  const bound = catalogForAgent(info, { name: "Ada", plugin: "codex", node: undefined }, undefined, multiple)!;
  assert.equal(bound.account, "named");
});

test("menu metadata describes explicit capabilities without upgrading unknown ones", () => {
  const view = accountCatalogView(plugin({ efforts: ["low", "high"] }), quota("a", [
    { id: "demo-a", name: "Demo A", description: null, context_window: 32000, efforts: [], image: false },
    { id: "demo-b", name: "Demo B", description: null, context_window: null },
  ], { models_known: true }))!;
  const a = findModel(view, "demo-a")!;
  const b = findModel(view, "demo-b")!;
  assert.equal(modelCapabilitySummary(a), "32k 上下文 · 不支持图片 · 无推理档位");
  assert.equal(modelCapabilitySummary(b), "推理档位：low/high");
  assert.equal(b.image, undefined);
  assert.equal(b.contextWindow, undefined);
});

test("only capabilities changing is enough to invalidate the saved effort and its catalog stamp", () => {
  const info = plugin({ model_revision: "rev-4" });
  const before = quota("a", [
    { id: "demo-a", name: "Demo A", description: null, context_window: 64000, efforts: ["low", "high"], image: true, aliases: ["demo-fast"] },
  ], { models_known: true, model_revision: "rev-4" });
  const after = quota("a", [
    { id: "demo-a", name: "Demo A", description: null, context_window: 32000, efforts: ["low"], image: false, aliases: ["demo-fast"] },
  ], { models_known: true, model_revision: "rev-4" });
  const oldView = accountCatalogView(info, before)!;
  const newView = accountCatalogView(info, after)!;
  assert.equal(validateSelection(oldView, "demo-a", "high"), undefined);
  assert.equal(validateSelection(newView, "demo-a", "high")?.code, "unsupported-effort");
  assert.equal(findModel(newView, "demo-a")!.image, false);
  assert.equal(findModel(newView, "demo-a")!.contextWindow, 32000);
  assert.notEqual(catalogStamp(oldView), catalogStamp(newView));
  // A late response carrying the old generation must not pass the new scope's validation.
  assert.equal(validateSelection(newView, "demo-fast", "high")?.code, "missing-model");
  assert.match(modelCapabilitySummary(findModel(newView, "demo-a")!), /不支持图片/);
});

test("@ mentions and /model confirm aliases, display names and multi-login hits with real IDs", () => {
  const info = plugin();
  const shared = (id: string, model: string, name: string, alias: string) =>
    accountCatalogView(info, quota(id, [
      { id: model, name, description: null, context_window: null, aliases: [alias] },
    ], { models_known: true }))!;
  const groups = [
    { plugin: "codex", account: "first", view: shared("first", "demo-a", "Shared Name", "fast") },
    { plugin: "codex", account: "second", view: shared("second", "demo-b", "Shared Name", "fast") },
  ];
  // Display name and alias across two logins require choosing the concrete login and real ID.
  for (const token of ["Shared Name", "shared name", "fast", "FAST"]) {
    const resolution = resolveMentionModelQuery(groups, token);
    assert.equal(resolution.kind, "choose", token);
    if (resolution.kind === "choose") {
      assert.deepEqual(resolution.hits.map((hit) => [hit.account, hit.model.id]), [
        ["first", "demo-a"],
        ["second", "demo-b"],
      ]);
    }
  }
  // A unique literally-equal real ID still works directly; case-only matches and the same
  // real ID on two logins must be confirmed.
  assert.deepEqual(resolveMentionModelQuery(groups, "demo-a"), {
    kind: "exact",
    plugin: "codex",
    account: "first",
    model: findModel(groups[0].view, "demo-a"),
  });
  const caseOnly = resolveMentionModelQuery(groups, "DEMO-A");
  assert.equal(caseOnly.kind, "choose");
  if (caseOnly.kind === "choose") {
    assert.deepEqual(caseOnly.hits.map((hit) => [hit.account, hit.model.id]), [["first", "demo-a"]]);
  }
  const duplicate = [
    { plugin: "codex", account: "first", view: shared("first", "demo-a", "Demo A", "fast") },
    { plugin: "codex", account: "second", view: shared("second", "demo-a", "Demo A", "fast") },
  ];
  const sameId = resolveMentionModelQuery(duplicate, "demo-a");
  assert.equal(sameId.kind, "choose");
  if (sameId.kind === "choose") {
    assert.deepEqual(sameId.hits.map((hit) => hit.account), ["first", "second"]);
  }
  assert.equal(resolveMentionModelQuery(groups, "nothing").kind, "none");
});

test("a new-protocol catalog without a managed login rejects a removed saved ID; old hub custom IDs stay", () => {
  const a = accountCatalogView(
    plugin({
      models: ["demo-a"],
      all_models: ["demo-a"],
      model_revision: "rev-1",
      model_details: [{ id: "demo-a", name: "Demo A", description: null, context_window: null }],
    }),
    undefined,
  )!;
  assert.equal(a.known, true);
  assert.equal(validateSelection(a, "demo-a"), undefined);

  const b = accountCatalogView(
    plugin({
      models: ["demo-b"],
      all_models: ["demo-b"],
      model_revision: "rev-2",
      model_details: [{ id: "demo-b", name: "Demo B", description: null, context_window: null }],
    }),
    undefined,
  )!;
  assert.equal(b.known, true);
  const removed = validateSelection(b, "demo-a", "high");
  assert.equal(removed?.code, "missing-model");
  assert.match(removed?.reason ?? "", /demo-a.*重新选择/);
  // The saved value keeps its original display name even after it disappeared from the catalog.
  assert.equal(findModel(b, "demo-a"), undefined);
  assert.equal(validateSelection(b, "demo-b"), undefined);

  // A built-in `model_revision` without any installed model package is only a generation
  // label: a never-confirmed custom ID stays valid, while the ID previously confirmed from
  // the package above is recognized as removed after rollback.
  const revisionOnly = accountCatalogView(
    plugin({ models: ["demo-b"], all_models: ["demo-b"], model_revision: "rev-2" }),
    undefined,
  )!;
  assert.equal(revisionOnly.known, false);
  assert.equal(validateSelection(revisionOnly, "demo-a")?.code, "missing-model");
  assert.equal(validateSelection(revisionOnly, "custom-local") ?? undefined, undefined);

  // Old Hub with neither extension field keeps accepting a custom ID not in its plugin list.
  const old = accountCatalogView(plugin({ models: ["demo-b"], all_models: ["demo-b"] }), undefined)!;
  assert.equal(old.known, false);
  assert.equal(validateSelection(old, "custom-local"), undefined);
});

test("an active model package's effective fallback catalog is authoritative even before discovery", () => {
  const active = plugin({
    models: ["demo-b"],
    all_models: ["demo-b"],
    model_revision: "rev-2",
    model_details: [{ id: "demo-b", name: "Demo B", description: null, context_window: null }],
  });
  // Login discovery is still unknown (`models_known=false`), but the same-generation response
  // is the fallback effective catalog from the active package: demo-a was removed.
  const unknownLogin = quota("work", [
    { id: "demo-b", name: "Demo B", description: null, context_window: null },
  ], { models_known: false, model_revision: "rev-2" });
  const view = accountCatalogView(active, unknownLogin)!;
  assert.equal(view.known, true);
  assert.deepEqual(view.models.map((model) => model.id), ["demo-b"]);
  const removed = validateSelection(view, "demo-a", "high");
  assert.equal(removed?.code, "missing-model");
  assert.match(removed?.reason ?? "", /demo-a.*重新选择/);
  assert.equal(validateSelection(view, "demo-b"), undefined);
  // The plugin aggregate itself is also authoritative with an active package.
  const aggregate = accountCatalogView(active, undefined)!;
  assert.equal(aggregate.known, true);
  assert.equal(validateSelection(aggregate, "demo-a")?.code, "missing-model");

  // Without an installed package, a built-in revision keeps legacy custom-ID behavior even
  // when discovery is unknown/empty.
  const noPackage = plugin({
    models: ["demo-b"],
    all_models: ["demo-b"],
    model_revision: "rev-2",
  });
  const legacyLogin = quota("work", [], { models_known: false, model_revision: "rev-2" });
  const legacy = accountCatalogView(noPackage, legacyLogin)!;
  assert.equal(legacy.known, false);
  assert.equal(validateSelection(legacy, "custom-local"), undefined);
  const legacyAggregate = accountCatalogView(noPackage, undefined)!;
  assert.equal(legacyAggregate.known, false);
  assert.equal(validateSelection(legacyAggregate, "custom-local"), undefined);
});

test("case-only @ID guesses and alias collisions wait for an explicit real ID and login", () => {
  const info = plugin();
  const first = accountCatalogView(info, quota("first", [
    { id: "FAST", name: "Fast Big", description: null, context_window: null },
  ], { models_known: true }))!;
  const second = accountCatalogView(info, quota("second", [
    { id: "demo-b", name: "Demo B", description: null, context_window: null, aliases: ["fast"] },
  ], { models_known: true }))!;
  const groups = [
    { plugin: "codex", account: "first", view: first },
    { plugin: "codex", account: "second", view: second },
  ];
  // `@fast` is neither the literal real ID FAST nor only the alias: both are candidates and
  // nothing runs until the person picks one explicit login/real ID.
  const resolution = resolveMentionModelQuery(groups, "fast");
  assert.equal(resolution.kind, "choose");
  if (resolution.kind === "choose") {
    assert.deepEqual(resolution.hits.map((hit) => [hit.account, hit.model.id]), [
      ["first", "FAST"],
      ["second", "demo-b"],
    ]);
  }
  // Only the literally equal unique ID runs immediately.
  assert.equal(resolveMentionModelQuery(groups, "FAST").kind, "exact");
  assert.equal(resolveMentionModelQuery(groups, "Fast").kind, "choose");
});

test("continuing a bound session keeps its image capability when a newer catalog restricts the ID", () => {
  const before = accountCatalogView(
    plugin({ model_revision: "rev-1" }),
    quota("a", [{ id: "demo-a", name: "Demo A", description: null, context_window: null, image: true }], {
      models_known: true,
      model_revision: "rev-1",
    }),
  )!;
  const after = accountCatalogView(
    plugin({ model_revision: "rev-2" }),
    quota("a", [{ id: "demo-a", name: "Demo A", description: null, context_window: null, image: false }], {
      models_known: true,
      model_revision: "rev-2",
    }),
  )!;
  const attached = [{ name: "shot.png", mime: "image/png" }];
  // Session started under A carries the verified binding image=true in its config.
  const config = { _vendor_model_v1: { id: "demo-a", image: true, efforts: ["low"] } };
  assert.equal(boundModelImage(config), true);
  assert.equal(continuationImageLimited({ config, supportImage: true }), false);
  const model = continuationModel(config, findModel(before, "demo-a"));
  assert.equal(model?.image, true);
  assert.equal(imageRestriction(attached, model), undefined);
  // The new catalog's same-ID model is restricted for a new selection, not continuation.
  assert.equal(findModel(after, "demo-a")!.image, false);
  assert.match(imageRestriction(attached, findModel(after, "demo-a")) ?? "", /不支持图片/);
  // A session explicitly bound to image=false stays restricted, and transport support still wins.
  assert.equal(continuationImageLimited({ config: { _vendor_model_v1: { image: false } }, supportImage: true }), true);
  assert.equal(continuationImageLimited({ config, supportImage: false }), true);
  assert.equal(boundModelImage({}), undefined);
});

test("a stale /model candidate reads the current scope's effort capability when clicked", () => {
  const a = accountCatalogView(
    plugin({ model_revision: "rev-1" }),
    quota("acct", [{ id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: ["low"] }], {
      models_known: true,
      model_revision: "rev-1",
    }),
  )!;
  const b = accountCatalogView(
    plugin({ model_revision: "rev-2" }),
    quota("acct", [{ id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: ["high"] }], {
      models_known: true,
      model_revision: "rev-2",
    }),
  )!;
  const removed = accountCatalogView(
    plugin({ model_revision: "rev-3" }),
    quota("acct", [{ id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: ["low"] }], {
      models_known: true,
      model_revision: "rev-3",
    }),
  )!;
  const otherAccount = accountCatalogView(
    plugin({ model_revision: "rev-2" }),
    quota("other", [{ id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: ["high"] }], {
      models_known: true,
      model_revision: "rev-2",
    }),
  )!;
  const staleCandidate = findModel(a, "demo-a")!;
  // Using the old candidate would have cleared B's supported high effort.
  assert.equal(effortAfterModelPick("high", staleCandidate), "");
  // Clicking the old candidate while the current account/generation B supports high keeps it.
  assert.equal(effortForModelPick(b, staleCandidate.id, "high"), undefined);
  assert.equal(effortForModelPick(otherAccount, staleCandidate.id, "high"), undefined);
  // When B/current account no longer supports high, the explicit switch clears it.
  assert.equal(effortForModelPick(removed, staleCandidate.id, "high"), "");
  // A current scope with no capability report (legacy) keeps the effort instead of guessing.
  const legacy = accountCatalogView(plugin(), undefined)!;
  assert.equal(effortForModelPick(legacy, "custom-local", "high"), undefined);
});

test("resetting to the plugin default keeps an effort when vendor effort capability is unknown", () => {
  assert.equal(effortAfterDefaultPick("high", undefined), undefined);
  assert.equal(effortAfterDefaultPick("high", ["high"]), undefined);
  assert.equal(effortAfterDefaultPick("high", ["low", "high"]), undefined);
  assert.equal(effortAfterDefaultPick("high", []), "");
  assert.equal(effortAfterDefaultPick("high", ["low"]), "");
  assert.equal(effortAfterDefaultPick(undefined, []), undefined);
});

test("a model confirmed from a package then rolled back to built-in is not accepted as a custom ID", () => {
  const pkg = plugin({
    models: ["demo-a"],
    all_models: ["demo-a"],
    model_revision: "rev-1",
    model_details: [{ id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: ["high"] }],
  });
  const before = accountCatalogView(pkg, undefined)!;
  assert.equal(before.known, true);
  // Saving/validating demo-a while package A is active confirms it for this scope.
  assert.equal(validateSelection(before, "demo-a", "high"), undefined);

  // Rollback to built-in removes model_details: the same scope is an unknown legacy catalog
  // again, but demo-a was confirmed from the package and is now removed.
  const builtin = plugin({ models: ["demo-b"], all_models: ["demo-b"], model_revision: "rev-builtin" });
  const after = accountCatalogView(builtin, undefined)!;
  assert.equal(after.known, false);
  const problem = validateSelection(after, "demo-a", "high");
  assert.equal(problem?.code, "missing-model");
  assert.match(problem?.reason ?? "", /demo-a.*重新选择/);
  // The original label can still be shown from the ID while the choice is rejected.
  assert.equal(findModel(after, "demo-a"), undefined);
  // An old-Hub custom ID never confirmed by an authoritative catalog stays valid.
  assert.equal(validateSelection(after, "custom-local") ?? undefined, undefined);
  // Another node's scope never borrows this confirmation.
  const otherNode = accountCatalogView(builtin, undefined, "node-2")!;
  assert.equal(validateSelection(otherNode, "demo-a") ?? undefined, undefined);
});

test("confirmed saved choices survive a reload and are isolated by connection, node, plugin and account", () => {
  const records = new Map<string, string>();
  const fakeStorage = {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => { records.set(key, String(value)); },
    removeItem: (key: string) => { records.delete(key); },
  };
  const globals = globalThis as { localStorage?: typeof fakeStorage };
  const previous = globals.localStorage;
  globals.localStorage = fakeStorage;
  try {
    clearConfirmedModelsStorageForTest();
    resetConfirmedModelsForTest();
    resetConnectionScopeForTest();
    const pkgA = plugin({
      models: ["demo-a"],
      all_models: ["demo-a"],
      model_revision: "rev-1",
      model_details: [{ id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: ["high"] }],
    });
    const saved = accountCatalogView(pkgA, undefined)!;
    rememberConfirmedModel(saved, "demo-a");
    assert.equal(validateSelection(saved, "demo-a", "high"), undefined);
    // Only the real ID and its scope key are stored — no model names or capabilities.
    const stored = records.get("crossagents.confirmedModels.v1") ?? "";
    assert.match(stored, /demo-a/);
    assert.doesNotMatch(stored, /Demo A|efforts|high/);

    // Closing and reopening the interface clears module memory but keeps the persisted evidence.
    resetConfirmedModelsForTest();
    const builtin = plugin({ models: ["demo-b"], all_models: ["demo-b"], model_revision: "rev-builtin" });
    const after = accountCatalogView(builtin, undefined)!;
    assert.equal(after.known, false);
    const removed = validateSelection(after, "demo-a", "high");
    assert.equal(removed?.code, "missing-model");
    assert.match(removed?.reason ?? "", /demo-a.*重新选择/);
    // A never-confirmed old-Hub custom ID stays valid.
    assert.equal(validateSelection(after, "custom-local"), undefined);

    // Another connection does not inherit the confirmation, and returning restores it.
    setConnectionScope("connection-b");
    assert.equal(validateSelection(after, "demo-a"), undefined);
    setConnectionScope(undefined);
    assert.equal(validateSelection(after, "demo-a")?.code, "missing-model");

    // Another node, plugin, or login on the same connection is also isolated.
    assert.equal(validateSelection(accountCatalogView(builtin, undefined, "node-2"), "demo-a"), undefined);
    const otherPlugin = accountCatalogView(plugin({ name: "claude", models: ["demo-b"], all_models: ["demo-b"] }), undefined)!;
    assert.equal(validateSelection(otherPlugin, "demo-a"), undefined);

    const first = quota("first", [{ id: "demo-a", name: "Demo A", description: null, context_window: null }], {
      models_known: false,
      model_revision: "rev-1",
    });
    const second = quota("second", [], { models_known: false });
    const scopedSaved = accountCatalogView(pkgA, first)!;
    assert.equal(scopedSaved.known, true);
    rememberConfirmedModel(scopedSaved, "demo-a");
    resetConfirmedModelsForTest();
    const builtinNoRevision = plugin({ models: ["demo-b"], all_models: ["demo-b"] });
    const legacyOtherLogin = accountCatalogView(builtinNoRevision, second)!;
    assert.equal(legacyOtherLogin.known, false);
    assert.equal(validateSelection(legacyOtherLogin, "demo-a"), undefined);
    const legacySameLogin = accountCatalogView(builtinNoRevision, quota("first", [], { models_known: false }))!;
    assert.equal(legacySameLogin.known, false);
    assert.equal(validateSelection(legacySameLogin, "demo-a")?.code, "missing-model");
  } finally {
    clearConfirmedModelsStorageForTest();
    resetConfirmedModelsForTest();
    resetConnectionScopeForTest();
    if (previous === undefined) delete globals.localStorage;
    else globals.localStorage = previous;
  }
});

test("chat model candidates are bound to their connection, node, login and catalog generation", () => {
  resetConnectionScopeForTest();
  const basePlugin = plugin({
    model_revision: "rev-1",
    model_details: [
      { id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: ["low", "high"] },
      { id: "demo-b", name: "Demo B", description: null, context_window: null, efforts: ["medium"] },
    ],
  });
  const viewA = accountCatalogView(
    basePlugin,
    quota("acct", [
      { id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: ["low", "high"] },
      { id: "demo-b", name: "Demo B", description: null, context_window: null, efforts: ["medium"] },
    ], { models_known: true, model_revision: "rev-1" }),
    "node-a",
  )!;
  const scope = modelCandidateScope(viewA);
  assert.ok(scope);
  const candidate = { plugin: "codex", account: "acct", model: "demo-a", scope };
  // The same connection/node/login/catalog accepts the candidate.
  assert.equal(validateModelCandidate(candidate, viewA), undefined);

  // Switching to node B with the same model ID invalidates the node-A candidate.
  const viewB = accountCatalogView(
    basePlugin,
    quota("acct", [
      { id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: ["low", "high"] },
      { id: "demo-b", name: "Demo B", description: null, context_window: null, efforts: ["medium"] },
    ], { models_known: true, model_revision: "rev-1" }),
    "node-b",
  )!;
  const nodeProblem = validateModelCandidate(candidate, viewB);
  assert.equal(nodeProblem?.code, "stale-catalog");
  assert.match(nodeProblem?.reason ?? "", /节点/);

  // Switching the hub connection invalidates the candidate even on the same node.
  setConnectionScope("connection-b");
  const connectionProblem = validateModelCandidate(candidate, viewA);
  assert.equal(connectionProblem?.code, "stale-catalog");
  assert.match(connectionProblem?.reason ?? "", /连接/);
  setConnectionScope(undefined);

  // A newer catalog generation that removes the real ID invalidates the candidate instead of
  // letting the old hit overwrite the saved selection or send on it.
  const removedView = accountCatalogView(
    plugin({
      model_revision: "rev-2",
      model_details: [
        { id: "demo-b", name: "Demo B", description: null, context_window: null, efforts: ["medium"] },
      ],
    }),
    quota("acct", [
      { id: "demo-b", name: "Demo B", description: null, context_window: null, efforts: ["medium"] },
    ], { models_known: true, model_revision: "rev-2" }),
    "node-a",
  )!;
  const removedProblem = validateModelCandidate(candidate, removedView);
  assert.equal(removedProblem?.code, "stale-catalog");
  assert.match(removedProblem?.reason ?? "", /目录/);

  // The same generation removing only capabilities also requires confirmation again.
  const changedView = accountCatalogView(
    plugin({
      model_revision: "rev-2",
      model_details: [
        { id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: ["low"] },
        { id: "demo-b", name: "Demo B", description: null, context_window: null, efforts: ["medium"] },
      ],
    }),
    quota("acct", [
      { id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: ["low"] },
      { id: "demo-b", name: "Demo B", description: null, context_window: null, efforts: ["medium"] },
    ], { models_known: true, model_revision: "rev-2" }),
    "node-a",
  )!;
  assert.equal(validateModelCandidate(candidate, changedView)?.code, "stale-catalog");

  // A candidate without a bound scope (for example restored legacy state) is never trusted.
  const unbound = validateModelCandidate({ ...candidate, scope: undefined }, viewA);
  assert.equal(unbound?.code, "stale-catalog");
});

test("a temporary switched-agent snapshot ends once the authoritative agent updates", () => {
  const base = {
    id: "a1",
    model: "demo-a",
    config: { account: "work", effort: "high", _vendor_model_v1: { image: true } },
  };
  // `/model A` returned an updated marker for the same model/effort: the authoritative agent
  // already carries the same binding, so the temporary snapshot adds nothing.
  const sameBinding = {
    agentId: base.id,
    fromStamp: modelBindingStamp(base),
    agent: { ...base, config: { ...base.config, _vendor_model_v1: { image: true, efforts: ["low", "high"] } } },
  };
  assert.equal(switchedAgentOverride(base, sameBinding), undefined);
  // After the menu changes effort, the authoritative agent wins over the old snapshot.
  const lowEffort = { ...base, config: { ...base.config, effort: "low" } };
  assert.notEqual(modelBindingStamp(lowEffort), modelBindingStamp(base));
  assert.equal(switchedAgentOverride(lowEffort, sameBinding), undefined);
  // The next `/model` decision reads that new effort from the authoritative agent.
  const view = accountCatalogView(
    plugin({ efforts: ["low", "high"] }),
    quota("work", [
      { id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: ["high"] },
    ], { models_known: true }),
  )!;
  assert.equal(effortForModelPick(view, "demo-a", "low"), "");
  assert.equal(effortForModelPick(view, "demo-a", "high"), undefined);
  // A genuinely different binding returned by an explicit switch applies until the parent's
  // authoritative agent catches up, then stops overriding it.
  const nextAgent = { id: "a1", model: "demo-b", config: { account: "work", effort: "medium" } };
  const realSwitch = { agentId: "a1", fromStamp: modelBindingStamp(base), agent: nextAgent };
  assert.equal(switchedAgentOverride(base, realSwitch), nextAgent);
  assert.equal(switchedAgentOverride(nextAgent, realSwitch), undefined);
});
