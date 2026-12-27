import assert from "node:assert/strict";
import { test } from "node:test";
import type { AccountQuota } from "@bindings/AccountQuota";
import type { PluginInfo } from "@bindings/PluginInfo";
import type { SessionCandidate } from "@bindings/SessionCandidate";
import { approvalReviewers, landingMessage, reviewCatalog, reviewEntry, reviewPrompt, reviewRequest, reviewSessions } from "./workReview.ts";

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
