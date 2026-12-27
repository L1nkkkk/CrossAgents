import assert from "node:assert/strict";
import { test } from "node:test";
import type { AccountQuota } from "@bindings/AccountQuota";
import type { PluginInfo } from "@bindings/PluginInfo";
import type { SessionCandidate } from "@bindings/SessionCandidate";
import { approvalReviewers, createReviewSession, landingMessage, reviewCatalog, reviewCreationBlocked, reviewEntry, reviewModelLabel, reviewProblem, reviewPrompt, reviewRequest, reviewSessions } from "./workReview.ts";

const run = { title: "更新策略", repo: "C:/project", base_branch: "main", branch: "crossagents/123", node: "node-2" };
const model = { kind: "model", plugin: "codex", model: "special", account: "team", effort: "high" } as const;
const plugin = { name: "codex", models: ["default"] } as PluginInfo;
test("approval preserves omitted choices, resets defaults and distinguishes real sessions from models", async () => {
  const calls: string[] = [];
  const choices = await approvalReviewers(["untouched", "reset", "session", "new", "copy", "other"], {
    reset: null, session: { kind: "session", id: "chosen" }, new: model, copy: model,
    other: { ...model, effort: "low" }, gone: model,
  }, async pick => { calls.push(pick.effort!); return "template-" + calls.length; });
  assert.deepEqual(calls, ["high", "low"]);
  assert.deepEqual(choices, {
    reset: null, session: { agent: "chosen", fresh: false }, new: { agent: "template-1", fresh: true },
    copy: { agent: "template-1", fresh: true }, other: { agent: "template-2", fresh: true },
  });
  assert.equal(await approvalReviewers(["untouched"], {}, async () => assert.fail()), undefined);
});
function login(id: string, logged_in: boolean) {
  return { account: { id, provider: "codex" }, models: [{ id: "special" }], status: { logged_in } } as AccountQuota;
}

test("reviewing keeps the model bound to the selected account, even after a quota refresh", () => {
  const other = login("other", true);
  const team = login("team", true);
  assert.equal(reviewEntry(reviewCatalog([plugin], [other, team]), model)?.login?.id, "team");
  assert.equal(reviewEntry(reviewCatalog([plugin], [other]), model), undefined);
  assert.equal(reviewEntry(reviewCatalog([plugin], [other, login("team", false)]), model)?.blocked?.key, "worker.notLoggedIn");
  assert.equal(reviewEntry(reviewCatalog([{ ...plugin, models_pinned: true }], [team]), model), undefined);
  assert.equal(reviewEntry(reviewCatalog([plugin], [team]), { kind: "session", id: "team" }), undefined);
});

test("review model confirmations are scoped to the execution node even without a managed login", () => {
  const local = login("team", true);
  const remote = { ...local, node: "node-2" };
  const catalog = reviewCatalog([plugin], [local, remote], { node: "node-2" });
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0].view.node, "node-2");
  assert.equal(reviewCatalog([plugin], [local], { node: "node-2" })[0].view.node, "node-2");
  assert.equal(reviewEntry(reviewCatalog([plugin], [remote]), model), undefined);
});

test("new reviews keep the execution node, workspace, account and reasoning setting", () => {
  const body = reviewRequest(run, model);
  assert.equal(body.node, run.node);
  assert.equal(body.cwd, run.repo);
  assert.equal(body.model, "special");
  assert.equal(body.plugin, "codex");
  assert.deepEqual(body.config, { account: "team", effort: "high" });
  assert.equal(body.worktree, undefined);
  assert.ok(!("node" in reviewRequest({ ...run, node: undefined }, model)));
});

test("a review creation conflict keeps the login and model, refreshes once and explains how to recover", async () => {
  const pick = { ...model };
  const reason = "目录代次冲突";
  let creates = 0;
  let refreshes = 0;
  await assert.rejects(
    createReviewSession(run, pick, async (request) => {
      creates++;
      assert.deepEqual(request, reviewRequest(run, model));
      throw Object.assign(new Error(reason), { status: 409 });
    }, () => { refreshes++; }),
    (err: Error) => err.message.includes(reason) && err.message.includes("重新选择"),
  );
  assert.equal(creates, 1);
  assert.equal(refreshes, 1);
  assert.deepEqual(pick, model);
  assert.ok(reviewModelLabel([], pick));
});

test("a review targets the branch diff, not the dirty checkout or a truncated preview", () => {
  const text = reviewPrompt(run, "  检查回退  ");
  assert.match(text, /main\.\.\.crossagents\/123/);
  assert.match(text, /忽略工作区未提交的改动/);
  assert.match(text, /重点关注：检查回退/);
  assert.doesNotMatch(reviewPrompt(run, " "), /重点关注/);
  assert.throws(() => reviewPrompt({ ...run, branch: "" }, ""), /没有可审核/);
});

test("session review stays in the repository, blocks busy sessions and requires no move", () => {
  const idle = { agent: { id: "a", cwd: "C:\\project", status: "idle" }, state: "idle", can_use: true } as SessionCandidate;
  const sessions = reviewSessions([
    idle,
    { ...idle, can_use: false, reason: "cannot_move" },
    { ...idle, busy_with: "正在处理另一项任务" },
    { ...idle, agent: { ...idle.agent, status: "running" } },
    { ...idle, agent: { ...idle.agent, cwd: "C:/another" } },
  ], run.repo);
  assert.deepEqual(sessions.map((s) => s.blocked), [undefined, undefined, "正在处理另一项任务", "会话正在工作"]);
});

test("landing refusal explains which files need attention, without hiding unrelated errors", () => {
  for (const state of ["staged", "uncommitted"]) {
    const message = landingMessage(`repo has ${state} changes on main. Landing refused. Call run_finish and report ...:\na.ts\nb.rs`, run);
    assert.match(message, /未合并/);
    assert.match(message, /crossagents\/123/);
    assert.match(message, /a.ts\nb.rs/);
    assert.doesNotMatch(message, /run_finish/);
  }
  assert.equal(landingMessage("network error", run), "network error");
});

test("known empty login has no reviewer models and saved reviewer keeps its original text with a reason", () => {
  const empty = { ...login("team", true), models_known: true, models: [], model_revision: "rev-2" } as AccountQuota;
  const info = { ...plugin, model_revision: "rev-2" } as PluginInfo;
  const catalog = reviewCatalog([info], [empty]);
  assert.deepEqual(catalog[0].plugin.models, []);
  assert.equal(reviewEntry(catalog, model), undefined);
  const problem = reviewProblem(catalog, model);
  assert.match(problem?.reason ?? "", /重新选择/);
  assert.equal(reviewModelLabel(catalog, model), "Special");

  // Another login still sees its own models, never the empty login's union.
  const other = login("other", true);
  const mixed = reviewCatalog([info], [empty, other]);
  assert.equal(reviewEntry(mixed, { ...model, account: "other" }), mixed.find((entry) => entry.login?.id === "other"));
  assert.equal(reviewEntry(mixed, model), undefined);

  // A pinned plugin still respects an account's known empty set and never lends another
  // login's pinned IDs to a non-empty login.
  const pinned = { ...info, models: ["demo-a"], all_models: ["demo-a"], models_pinned: true } as PluginInfo;
  const emptyLogin = { ...login("empty", true), models_known: true, models: [], model_revision: "rev-2" } as AccountQuota;
  const firstLogin = {
    ...login("first", true),
    models_known: true,
    model_revision: "rev-2",
    models: [{ id: "demo-a", name: "Demo A", description: null, context_window: null }],
  } as AccountQuota;
  const secondLogin = {
    ...login("second", true),
    models_known: true,
    model_revision: "rev-2",
    models: [{ id: "demo-b", name: "Demo B", description: null, context_window: null }],
  } as AccountQuota;
  const pinnedCatalog = reviewCatalog([pinned], [firstLogin, emptyLogin, secondLogin]);
  const emptyGroup = pinnedCatalog.find((entry) => entry.login?.id === "empty")!;
  const secondGroup = pinnedCatalog.find((entry) => entry.login?.id === "second")!;
  assert.deepEqual(emptyGroup.view.models, []);
  assert.equal(reviewEntry(pinnedCatalog, { kind: "model", plugin: "codex", model: "demo-a", account: "empty" }), undefined);
  // Non-pinned aggregate: another login's model never appears for 乙.
  const unpinnedCatalog = reviewCatalog([{ ...pinned, models_pinned: false, models: ["demo-a", "demo-b"], all_models: ["demo-a", "demo-b"] }], [firstLogin, emptyLogin, secondLogin]);
  const unpinnedSecond = unpinnedCatalog.find((entry) => entry.login?.id === "second")!;
  assert.deepEqual(unpinnedSecond.view.models.map((m) => m.id), ["demo-b"]);
  assert.equal(reviewEntry(unpinnedCatalog, { kind: "model", plugin: "codex", model: "demo-a", account: "second" }), undefined);
  assert.match(reviewProblem(pinnedCatalog, { kind: "model", plugin: "codex", model: "demo-a", account: "empty" })?.reason ?? "", /重新选择/);
  assert.ok(secondGroup);
});

test("a removed reviewer model or login is not remapped to an alias target or another login", () => {
  const info = {
    ...plugin,
    models: ["demo-b"],
    all_models: ["demo-b"],
    model_revision: "rev-2",
    model_details: [
      { id: "demo-b", name: "Demo B", description: null, context_window: null, aliases: ["demo-fast"] },
    ],
  } as PluginInfo;
  const account = {
    ...login("team", true),
    models_known: true,
    model_revision: "rev-2",
    models: [
      { id: "demo-b", name: "Demo B", description: null, context_window: null, aliases: ["demo-fast"] },
    ],
  } as AccountQuota;
  const catalog = reviewCatalog([info], [account]);
  const removed = { kind: "model", plugin: "codex", model: "demo-a", account: "team" } as const;
  assert.equal(reviewEntry(catalog, removed), undefined);
  assert.equal(reviewProblem(catalog, removed)?.code, "missing-model");
  assert.equal(reviewModelLabel(catalog, removed), "Demo A");
  // An alias-shaped saved value is a missing real ID, never resolved to demo-b.
  const aliasSaved = { kind: "model", plugin: "codex", model: "demo-fast", account: "team" } as const;
  assert.equal(reviewProblem(catalog, aliasSaved)?.code, "missing-model");
  const goneLogin = { kind: "model", plugin: "codex", model: "demo-b", account: "gone" } as const;
  assert.equal(reviewProblem(catalog, goneLogin)?.code, "missing-login");
  assert.match(reviewProblem(catalog, goneLogin)?.reason ?? "", /gone/);
});

test("an unsupported reviewer effort asks for a reselect, while a real ID keeps account and effort", () => {
  const info = {
    ...plugin,
    models: ["demo-a"],
    all_models: ["demo-a"],
    model_revision: "rev-3",
    efforts: ["low", "high"],
  } as PluginInfo;
  const account = {
    ...login("team", true),
    models_known: true,
    model_revision: "rev-3",
    models: [{ id: "demo-a", name: "Demo A", description: null, context_window: null, efforts: [] }],
  } as AccountQuota;
  const catalog = reviewCatalog([info], [account]);
  const pick = { kind: "model", plugin: "codex", model: "demo-a", account: "team", effort: "high" } as const;
  assert.equal(reviewProblem(catalog, pick)?.code, "unsupported-effort");
  assert.match(reviewProblem(catalog, pick)?.reason ?? "", /不支持.*high/);
  // Clearing the effort makes it valid; new review still submits the real ID and account.
  assert.equal(reviewProblem(catalog, { ...pick, effort: "" }), undefined);
  assert.deepEqual(reviewRequest(run, { ...pick, effort: "" }).config, { account: "team" });
  assert.equal(reviewRequest(run, pick).model, "demo-a");
  assert.equal(reviewRequest(run, pick).node, "node-2");
});

test("review picker uses scoped model names and aliases only for display/search", () => {
  const info = {
    ...plugin,
    models: ["demo-a"],
    all_models: ["demo-a"],
    model_details: [
      { id: "demo-a", name: "Demo A", description: "fast", context_window: null, aliases: ["demo-fast"] },
    ],
  } as PluginInfo;
  const account = {
    ...login("team", true),
    models_known: true,
    models: [{ id: "demo-a", name: "Demo A", description: "fast", context_window: null, aliases: ["demo-fast"] }],
  } as AccountQuota;
  const catalog = reviewCatalog([info], [account]);
  assert.equal(reviewModelLabel(catalog, { ...model, model: "demo-a" }), "Demo A");
  assert.equal(catalog[0].plugin.models.includes("demo-fast"), false);
  assert.equal(reviewProblem(catalog, { ...model, model: "demo-fast" })?.code, "missing-model");
});

test("pinned reviewer models honor each login's effective list and reject a removed saved item", () => {
  const info = {
    ...plugin,
    models: ["A", "B"],
    all_models: ["A", "B"],
    models_pinned: true,
    model_revision: "rev-1",
  } as PluginInfo;
  const first = {
    ...login("first", true),
    models_known: true,
    model_revision: "rev-1",
    models: [{ id: "A", name: "A", description: null, context_window: null }],
  } as AccountQuota;
  const second = {
    ...login("second", true),
    models_known: true,
    model_revision: "rev-1",
    models: [
      { id: "A", name: "A", description: null, context_window: null },
      { id: "B", name: "B", description: null, context_window: null },
    ],
  } as AccountQuota;
  const catalog = reviewCatalog([info], [first, second]);
  const firstGroup = catalog.find((entry) => entry.login?.id === "first")!;
  const secondGroup = catalog.find((entry) => entry.login?.id === "second")!;
  assert.deepEqual(firstGroup.view.models.map((m) => m.id), ["A"]);
  assert.deepEqual(secondGroup.view.models.map((m) => m.id), ["A", "B"]);
  const savedB = { kind: "model", plugin: "codex", model: "B", account: "first" } as const;
  assert.equal(reviewEntry(catalog, savedB), undefined);
  assert.equal(reviewProblem(catalog, savedB)?.code, "missing-model");
  assert.match(reviewProblem(catalog, savedB)?.reason ?? "", /重新选择/);
  assert.equal(
    reviewEntry(catalog, { kind: "model", plugin: "codex", model: "B", account: "second" })?.login?.id,
    "second",
  );
});

test("catalog refresh locks block creating a new review session but not an existing-session review", () => {
  const existing = { kind: "session", id: "s1" } as const;
  const fresh = { kind: "model", plugin: "codex", model: "demo-a", account: "team" } as const;
  // While refreshing or failed, an existing review session still sends through api.chat.
  for (const refreshBlocked of [true, false]) {
    assert.equal(reviewCreationBlocked(existing, refreshBlocked), false);
  }
  // Creating a new review session waits for the catalog in both blocked states.
  assert.equal(reviewCreationBlocked(fresh, true), true);
  assert.equal(reviewCreationBlocked(fresh, false), false);
  assert.equal(reviewCreationBlocked(undefined, true), false);
});

test("a failed vendor re-read blocks new reviews for that vendor only", () => {
  const loginOf = (id: string, provider: string, model: string, revision: string): AccountQuota => ({
    ...login(id, true),
    account: { ...login(id, true).account, provider, label: id, home: `/home/${id}` },
    models_known: true,
    model_revision: revision,
    models: [{ id: model, name: model, description: null, context_window: null }],
  });
  const codex = {
    ...plugin,
    name: "codex",
    models: ["demo-a"],
    all_models: ["demo-a"],
    model_revision: "rev-1",
  } as PluginInfo;
  const claude = {
    ...plugin,
    name: "claude",
    models: ["demo-c"],
    all_models: ["demo-c"],
    model_revision: "rev-2",
  } as PluginInfo;
  const catalog = reviewCatalog(
    [codex, claude],
    [loginOf("codex-work", "codex", "demo-a", "rev-1"), loginOf("claude-work", "claude", "demo-c", "rev-2")],
    {
      vendorError: (info) => info.name === "codex"
        ? "厂商「codex」的账号模型重读失败：signed out，请重新同步官方源后再试。"
        : undefined,
    },
  );
  const codexPick = { kind: "model", plugin: "codex", model: "demo-a", account: "codex-work" } as const;
  const claudePick = { kind: "model", plugin: "claude", model: "demo-c", account: "claude-work" } as const;
  const blocked = reviewProblem(catalog, codexPick);
  assert.equal(blocked?.code, "stale-catalog");
  assert.match(blocked?.reason ?? "", /signed out/);
  assert.equal(catalog.find((entry) => entry.plugin.name === "codex")?.refreshError !== undefined, true);
  // Another vendor's review is unaffected by the failed one.
  assert.equal(reviewProblem(catalog, claudePick), undefined);
  assert.equal(reviewEntry(catalog, claudePick)?.login?.id, "claude-work");
  assert.equal(reviewCreationBlocked(claudePick, false), false);
  // An existing review session path stays available regardless of the vendor failure.
  assert.equal(reviewCreationBlocked({ kind: "session", id: "s1" }, false), false);
});
