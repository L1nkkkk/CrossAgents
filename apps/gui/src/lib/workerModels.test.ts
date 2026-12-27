import assert from "node:assert/strict";
import { test } from "node:test";
import type { AccountQuota } from "@bindings/AccountQuota";
import type { AccountStatus } from "@bindings/AccountStatus";
import type { Capabilities } from "@bindings/Capabilities";
import type { PluginInfo } from "@bindings/PluginInfo";
import { hasKey, t } from "./i18n.ts";
import { modelPickValue, parseModelPick, pluginBlock, reasoningWorkerRequest, retainedWorkerChoice, workerAgentRequest, workerModelGroups, workerModelLabel, workerPickTarget, workerScopeKey, workerSelectionProblem, workerTarget } from "./workerModels.ts";
import { accountCatalogView, validateSelection } from "./accountCatalog.ts";

const plugin = (name: string, models: string[], extra: Partial<PluginInfo> = {}): PluginInfo => ({
  name,
  models,
  all_models: models,
  shown: null,
  models_pinned: false,
  driver: "acp-generic",
  capabilities: {} as Capabilities,
  efforts: [],
  efforts_by_model: {},
  reasoning_mode: "effort_flag",
  ...extra,
});

const account = (id: string, provider: string, logged_in: boolean): AccountQuota => ({
  account: { id, provider, label: id, codebuddy_site: null, home: `/home/${id}`, created_at: "2026-01-01T00:00:00Z" },
  status: { logged_in } as AccountStatus,
  models: [],
  agents: [],
});

test("task reasoning overrides are isolated and preserve login, driver and persona", () => {
  const template = workerAgentRequest({ plugin: "codex", model: "gpt-6.1-sol", account: "work" }, "/repo");
  template.driver = "codex-native";
  template.config = { account: "work", effort: "high", setting_sources: ["project"] };
  template.profile.persona = "Review carefully";
  const low = reasoningWorkerRequest(template, "/task", { model: template.model, effort: "low" });
  const max = reasoningWorkerRequest(template, "/task", { model: template.model, effort: "max" });
  assert.deepEqual(low.config, { account: "work", effort: "low", setting_sources: ["project"] });
  assert.deepEqual(max.config, { account: "work", effort: "max", setting_sources: ["project"] });
  assert.deepEqual(template.config, { account: "work", effort: "high", setting_sources: ["project"] });
  assert.equal(low.driver, "codex-native");
  assert.equal(low.profile.persona, "Review carefully");
  assert.deepEqual(reasoningWorkerRequest(template, "/task", { model: template.model, effort: "" }).config, { account: "work", setting_sources: ["project"] });
  const variantsPlugin = plugin("cursor", [], { reasoning_mode: "model_variants" });
  const cursor = reasoningWorkerRequest({ ...template, plugin: "cursor" }, "/task", { model: "claude-opus-5-thinking-max", effort: "max" }, variantsPlugin);
  assert.equal(cursor.model, "claude-opus-5-thinking-max");
  assert.deepEqual(cursor.config, { account: "work", setting_sources: ["project"] });
  const hybridPlugin = plugin("antigravity", [], { reasoning_mode: "hybrid" });
  const agySuffixed = reasoningWorkerRequest({ ...template, plugin: "antigravity" }, "/task", { model: "gemini-4-neon-xhigh", effort: "medium" }, hybridPlugin);
  assert.equal(agySuffixed.model, "gemini-4-neon-xhigh");
  assert.deepEqual(agySuffixed.config, { account: "work", setting_sources: ["project"] });
  const agyBare = reasoningWorkerRequest({ ...template, plugin: "antigravity" }, "/task", { model: "gemini-3.8-flash", effort: "medium" }, hybridPlugin);
  assert.equal(agyBare.model, "gemini-3.8-flash");
  assert.deepEqual(agyBare.config, { account: "work", effort: "medium", setting_sources: ["project"] });
  // A model whose `efforts_by_model` entry is empty never gets `config.effort`.
  const perModelPlugin = plugin("with", [], { reasoning_mode: "effort_flag", efforts_by_model: { "deepseek-v3.1": [] } });
  const noEffortModel = reasoningWorkerRequest({ ...template, plugin: "with" }, "/task", { model: "deepseek-v3.1", effort: "high" }, perModelPlugin);
  assert.deepEqual(noEffortModel.config, { account: "work", setting_sources: ["project"] });
});

test("every installed plugin's models are listed, grouped by family", () => {
  const groups = workerModelGroups([plugin("claude", ["claude-opus-4-1"]), plugin("codex", ["gpt-5-codex"]), plugin("with", ["glm-5.3", "claude-sonnet-4-5"])]);
  assert.deepEqual(
    groups.map((g) => g.key),
    ["claude", "openai", "glm"],
  );
  assert.deepEqual(
    groups.flatMap((g) => g.options.map((o) => `${o.plugin}/${o.model}`)),
    ["claude/claude-opus-4-1", "with/claude-sonnet-4-5", "codex/gpt-5-codex", "with/glm-5.3"],
  );
  // A plugin with nothing on offer contributes nothing.
  assert.deepEqual(workerModelGroups([plugin("codebuddy", [])]), []);
});

test("a model from another plugin makes the worker on that plugin and login, not the lead's", () => {
  const accounts = [account("claude-max", "claude", true), account("with-main", "with", true)];
  const lead = { plugin: "claude", account: "claude-max" };
  const target = workerTarget("with", "deepseek-v4-flash", accounts, lead);
  assert.deepEqual(target, { plugin: "with", model: "deepseek-v4-flash", account: "with-main" });

  const request = workerAgentRequest(target, "C:/work/shop");
  assert.equal(request.plugin, "with");
  assert.equal(request.model, "deepseek-v4-flash");
  assert.equal(request.role, "worker");
  assert.equal(request.cwd, "C:/work/shop");
  assert.equal((request.config as Record<string, unknown>).account, "with-main");
  // The lead's login pays only for its own plugin.
  assert.notEqual((request.config as Record<string, unknown>).account, "claude-max");
});

test("the same plugin reuses the lead's login", () => {
  const accounts = [account("claude-max", "claude", true), account("claude-pro", "claude", true)];
  assert.equal(workerTarget("claude", "claude-sonnet-4-5", accounts, { plugin: "claude", account: "claude-pro" }).account, "claude-pro");
  // A lead with no explicit login uses the vendor's own login, not a managed account.
  assert.equal(workerTarget("claude", "claude-sonnet-4-5", accounts, { plugin: "claude" }).account, undefined);
  // A logged-out lead login falls back to one that is signed in.
  const mixed = [account("claude-max", "claude", false), account("claude-pro", "claude", true)];
  assert.equal(workerTarget("claude", "claude-sonnet-4-5", mixed, { plugin: "claude", account: "claude-max" }).account, "claude-pro");
  // No account of ours means the vendor's own machine login, which is not named.
  assert.equal(workerTarget("with", "glm-5.3", []).account, undefined);
});

test("a plugin with no signed-in login keeps its models, disabled with the reason", () => {
  const groups = workerModelGroups([plugin("kimi", ["kimi-k3"])], [account("kimi-work", "kimi", false)]);
  assert.equal(groups[0].options[0].blocked?.key, "worker.notLoggedIn");
  assert.equal(t(groups[0].options[0].blocked!.key), "未登录");
  assert.equal(pluginBlock(plugin("kimi", ["kimi-k3"]), [account("kimi-work", "kimi", false)])?.key, "worker.notLoggedIn");
  assert.equal(pluginBlock(plugin("kimi", ["kimi-k3"]), [account("kimi-work", "kimi", true)]), undefined);
});

test("a native plugin whose CLI is not installed is disabled with that reason", () => {
  const missing: PluginInfo = { ...plugin("codebuddy", ["hy4-preview"]), cli: { installed: false } as PluginInfo["cli"] };
  const groups = workerModelGroups([missing]);
  assert.equal(groups[0].options[0].blocked?.key, "worker.notInstalled");
  assert.equal(t(groups[0].options[0].blocked!.key), "CLI 未安装");
});

test("a model offered by two plugins carries its plugin in the label", () => {
  const options = workerModelGroups([plugin("with", ["glm-5.3"]), plugin("gateway", ["glm-5.3"])]).flatMap((g) => g.options);
  assert.equal(options.length, 2);
  assert.equal(workerModelLabel(options[0], options), "Glm 5.3 · With");
  assert.equal(workerModelLabel(options[1], options), "Glm 5.3 · Gateway");
  const single = workerModelGroups([plugin("with", ["glm-5.3"])]).flatMap((g) => g.options);
  assert.equal(workerModelLabel(single[0], single), "Glm 5.3");
});

test("picks carry plugin, model, login and node, and malformed ones are refused", () => {
  assert.deepEqual(parseModelPick(modelPickValue("with", "deepseek/v4")), { plugin: "with", model: "deepseek/v4" });
  const bound = parseModelPick(modelPickValue("with", "deepseek/v4", "work", "node-2"));
  assert.deepEqual(bound, { plugin: "with", model: "deepseek/v4", account: "work", node: "node-2", bound: true });
  const local = parseModelPick(modelPickValue("with", "glm-5.3", undefined, ""));
  assert.deepEqual(local, { plugin: "with", model: "glm-5.3", bound: true });
  assert.equal(parseModelPick("model:"), undefined);
  assert.equal(parseModelPick("model:with/"), undefined);
  assert.equal(parseModelPick("agent:a1"), undefined);
});

test("a selected Worker keeps its original login and node when that login goes offline", () => {
  const info = plugin("codex", ["demo-a"], {
    model_revision: "rev-2",
    model_details: [{ id: "demo-a", name: "Demo A", description: null, context_window: null }],
  });
  const login = (id: string, logged_in: boolean): AccountQuota => ({
    ...account(id, "codex", logged_in),
    node: "node-2",
    models_known: true,
    model_revision: "rev-2",
    models: [{ id: "demo-a", name: "Demo A", description: null, context_window: null }],
  });
  const pick = parseModelPick(modelPickValue("codex", "demo-a", "first", "node-2"))!;
  // The original login is gone; another login offers the same real model ID.
  const afterRemoval = [login("second", true)];
  const target = workerPickTarget(pick, afterRemoval, { plugin: "codex", account: "second" }, "node-2");
  assert.deepEqual(target, { plugin: "codex", model: "demo-a", account: "first", node: "node-2" });
  const problem = workerSelectionProblem(info, target.account, target.model, undefined, afterRemoval, "node-2");
  assert.equal(problem?.code, "missing-login");
  assert.match(problem?.reason ?? "", /first.*重新选择/);
  // Logged out (but still listed) is also an explicit reason; never silently use second.
  const afterLogout = [login("first", false), login("second", true)];
  const logoutProblem = workerSelectionProblem(info, target.account, target.model, undefined, afterLogout, "node-2");
  assert.equal(logoutProblem?.code, "missing-login");
  assert.match(logoutProblem?.reason ?? "", /退出登录/);
  assert.equal(workerPickTarget(pick, afterLogout, { plugin: "codex", account: "second" }, "node-2").account, "first");
  // The create request carries the bound node and login, never the replacement login.
  const request = workerAgentRequest(target, "C:/repo");
  assert.equal((request.config as Record<string, unknown>).account, "first");
  assert.equal(request.node, "node-2");
});

test("a manual default Worker choice survives a catalog refresh that removes its model", () => {
  const before = plugin("codex", ["demo-a", "worker-a", "worker-b"], {
    efforts: ["low", "high"],
    model_revision: "rev-1",
    model_details: [
      { id: "demo-a", name: "Demo A", description: null, context_window: null },
      { id: "worker-a", name: "Worker A", description: null, context_window: null, efforts: ["low", "high"] },
      { id: "worker-b", name: "Worker B", description: null, context_window: null, efforts: ["low", "high"] },
    ],
  });
  const quota = (models: string[], revision: string): AccountQuota => ({
    ...account("work", "codex", true),
    models_known: true,
    model_revision: revision,
    models: models.map((id) => ({ id, name: id, description: null, context_window: null })),
  });
  const scope = workerScopeKey({
    node: "",
    workspace: "C:/repo",
    session: "",
    workerId: "",
    plugin: "codex",
    account: "work",
    leadKind: "model",
    leadId: "codex:work",
  });
  const draft = { key: scope, choice: { model: "worker-a", effort: "high" } };
  // Catalog A: the choice is valid. Catalog B removes worker-a and offers worker-b instead.
  const viewA = accountCatalogView(before, quota(["demo-a", "worker-a", "worker-b"], "rev-1"))!;
  assert.equal(validateSelection(viewA, "worker-a", "high"), undefined);
  // A catalog refresh does not alter the user-selected scope, so the original model/effort stays.
  const sameScope = workerScopeKey({
    node: "",
    workspace: "C:/repo",
    session: "",
    workerId: "",
    plugin: "codex",
    account: "work",
    leadKind: "model",
    leadId: "codex:work",
  });
  const retained = retainedWorkerChoice(draft, sameScope)!;
  assert.deepEqual(retained, { model: "worker-a", effort: "high" });
  const after = plugin("codex", ["demo-a", "worker-b"], {
    efforts: ["low", "high"],
    model_revision: "rev-2",
    model_details: [
      { id: "demo-a", name: "Demo A", description: null, context_window: null },
      { id: "worker-b", name: "Worker B", description: null, context_window: null, efforts: ["low", "high"] },
    ],
  });
  const viewB = accountCatalogView(after, quota(["demo-a", "worker-b"], "rev-2"))!;
  const problem = validateSelection(viewB, retained.model, retained.effort);
  assert.equal(problem?.code, "missing-model");
  assert.match(problem?.reason ?? "", /worker-a.*重新选择/);
  // Changing the active scope (worker/lead) clears the retained choice instead.
  const otherScope = workerScopeKey({ ...{ plugin: "codex", account: "work" }, leadId: "codex:other" });
  assert.equal(retainedWorkerChoice(draft, otherScope), undefined);
});

test("every key this module can return is in the dictionary", () => {
  const keys = ["worker.notLoggedIn", "worker.notInstalled", "worker.unknownPick", "plan.newWorkerFamily"];
  assert.deepEqual(keys.filter((k) => !hasKey(k)), []);
});

test("worker groups respect a known empty login and remote node scoping", () => {
  const info = plugin("codex", ["demo-a", "demo-b"], { model_revision: "rev-2", efforts: ["low", "high"] });
  const empty = {
    ...account("empty", "codex", true),
    models_known: true,
    model_revision: "rev-2",
    node: "local",
    models: [],
  } as AccountQuota;
  assert.deepEqual(workerModelGroups([info], [empty], undefined, ""), []);

  const remote = {
    ...account("remote", "codex", true),
    models_known: true,
    model_revision: "rev-2",
    node: "node-2",
    models: [{ id: "demo-b", name: "Demo B", description: null, context_window: null, aliases: ["demo-fast"] }],
  } as AccountQuota;
  // The local empty login is not replaced by the remote login's model.
  assert.deepEqual(workerModelGroups([info], [empty, remote], undefined, ""), []);
  const groups = workerModelGroups([info], [empty, remote], undefined, "node-2");
  assert.deepEqual(groups.flatMap((g) => g.options.map((o) => `${o.plugin}/${o.model}/${o.account}`)), ["codex/demo-b/remote"]);
  assert.equal(groups.flatMap((g) => g.options)[0].modelInfo?.name, "Demo B");
});

test("worker selection validation rejects removed models, removed logins and unsupported efforts", () => {
  const info = plugin("codex", ["demo-a"], { model_revision: "rev-2", efforts: ["low", "high"] });
  const login: AccountQuota = {
    ...account("work", "codex", true),
    models_known: true,
    model_revision: "rev-2",
    models: [{ id: "demo-a", name: "Demo A", description: null, context_window: null }],
  };
  assert.equal(workerSelectionProblem(info, "work", "demo-a", "high", [login]), undefined);
  assert.equal(workerSelectionProblem(info, "work", "demo-a", "", [login]), undefined);
  assert.equal(workerSelectionProblem(info, "work", "demo-a", "xhigh", [login])?.code, "unsupported-effort");
  const noEffort = { ...login, models: [{ ...login.models[0], efforts: [] }] };
  assert.equal(workerSelectionProblem(info, "work", "demo-a", "high", [noEffort])?.code, "unsupported-effort");
  assert.equal(workerSelectionProblem(info, "gone", "demo-a", "", [login])?.code, "missing-login");
  assert.equal(workerSelectionProblem(info, "work", "demo-gone", "", [login])?.code, "missing-model");
  // An old Hub without models_known keeps the fallback; a known empty login does not.
  const old = { ...login, models_known: undefined, models: [] };
  assert.equal(workerSelectionProblem(info, "work", "demo-a", "", [old]), undefined);
  const empty = { ...login, models_known: true, models: [] };
  assert.equal(workerSelectionProblem(info, "work", "demo-a", "", [empty])?.code, "empty-catalog");
});

test("worker model groups expose a failed vendor's refresh error only for that vendor", () => {
  const codex = plugin("codex", ["demo-a"], { model_revision: "rev-1" });
  const claude = plugin("claude", ["demo-c"], { model_revision: "rev-2" });
  const groups = workerModelGroups([codex, claude], [], undefined, "", {
    vendorError: (info) => info.name === "codex" ? "厂商「codex」重读失败：signed out" : undefined,
  });
  const options = groups.flatMap((group) => group.options);
  assert.match(options.find((option) => option.plugin === "codex")?.refreshError ?? "", /signed out/);
  assert.equal(options.find((option) => option.plugin === "claude")?.refreshError, undefined);
});
