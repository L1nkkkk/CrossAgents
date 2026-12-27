// Who a task's new Worker is when the person picks a model while approving a plan: every
// installed plugin's models, grouped by family, each mapped back to the plugin that offers it
// and to a login of that plugin. Pure, tested in workerModels.test.ts.

import type { AccountQuota } from "@bindings/AccountQuota";
import type { Agent } from "@bindings/Agent";
import type { CreateAgentRequest } from "@bindings/CreateAgentRequest";
import type { PluginInfo } from "@bindings/PluginInfo";
import type { Key } from "./i18n";
import { accountOf, effortOf, groupModels, vendorLabel, workerModelFor } from "./models.ts";
import { modelDisplay } from "./modelDisplay.ts";
import { cursorMode, isVariantsOnly, reasoningModeOf } from "./reasoning.ts";
import {
  accountCatalogView,
  catalogForAgent,
  sameNode,
  validateSelection,
  type CatalogModel,
  type SelectionProblem,
} from "./accountCatalog.ts";
import { captureSubmissionScope, selectionGateProblem, submissionScopeChanged, type SelectionGateSources } from "./selectionGate.ts";

/** The lead, when one is known: its plugin decides whose login a new worker uses. */
export type LeadRef = { plugin?: string; account?: string };

/** Why a plugin's models cannot be used now; the entry stays listed and disabled. */
export type WorkerBlock = { key: Key };

export type WorkerModelOption = {
  plugin: string;
  model: string;
  /** Scoped metadata for the picker (display name, aliases, explicit restrictions). */
  modelInfo?: CatalogModel;
  /** A login of this plugin, when it has any; absent means the vendor's own machine login. */
  account?: string;
  blocked?: WorkerBlock;
  /** A vendor-scoped background account/model re-read failure for this plugin generation. */
  refreshError?: string;
};

/** One family's models, in the order the settings page uses. */
export type WorkerModelGroup = { key: string; label: string; options: WorkerModelOption[] };

/** A model plus the plugin and login a new agent for it runs on. */
export type WorkerTarget = { plugin: string; model: string; account?: string; node?: string };

/** A selected new-worker model, bound to its node, login and real model ID. */
export type WorkerPick = {
  plugin: string;
  model: string;
  account?: string;
  node?: string;
  /** Present for picks made by this GUI: account/node were captured, never re-resolved. */
  bound?: boolean;
};

/**
 * The login a new agent of `plugin` uses: the lead's own when it is the same plugin and that
 * login is signed in, else the plugin's first signed-in one. No accounts at all means the
 * vendor's own machine login, which is not ours to name.
 */
export function loginFor(plugin: string, accounts: readonly AccountQuota[], lead?: LeadRef): string | undefined {
  const own = accounts.filter((a) => a.account.provider === plugin);
  if (lead?.plugin === plugin) {
    // Same plugin: the lead's own login, exactly — including its absence, which means the
    // vendor's own login rather than any managed account.
    if (!lead.account) return undefined;
    const preferred = own.find((a) => a.account.id === lead.account);
    if (preferred?.status.logged_in) return preferred.account.id;
  }
  return own.find((a) => a.status.logged_in)?.account.id;
}

/** Why this plugin cannot run a model now; absent when it can (or when only the hub knows). */
export function pluginBlock(plugin: PluginInfo, accounts: readonly AccountQuota[]): WorkerBlock | undefined {
  // A native plugin whose CLI is not on this machine cannot start an agent, whatever its
  // configured models say.
  if (plugin.cli && !plugin.cli.installed) return { key: "worker.notInstalled" };
  const own = accounts.filter((a) => a.account.provider === plugin.name);
  return own.length > 0 && !own.some((a) => a.status.logged_in) ? { key: "worker.notLoggedIn" } : undefined;
}

/**
 * Every installed plugin's offered models, by family, newest first within a family. A plugin
 * with no signed-in login keeps its models in the list, disabled and with the reason.
 */
export function workerModelGroups(
  plugins: readonly PluginInfo[],
  accounts: readonly AccountQuota[] = [],
  lead?: LeadRef,
  node?: string | null,
  options: { vendorError?: (plugin: PluginInfo) => string | undefined } = {},
): WorkerModelGroup[] {
  const scoped = node === undefined ? accounts : accounts.filter((a) => sameNode(a.node, node));
  const all: WorkerModelOption[] = [];
  for (const plugin of plugins) {
    const blocked = pluginBlock(plugin, scoped);
    const refreshError = options.vendorError?.(plugin);
    const account = blocked ? undefined : loginFor(plugin.name, scoped, lead);
    const quota = account
      ? scoped.find((a) => a.account.provider === plugin.name && a.account.id === account)
      : undefined;
    const view = accountCatalogView(plugin, quota, node);
    if (!view) continue;
    for (const model of view.models) {
      all.push({
        plugin: plugin.name,
        model: model.id,
        modelInfo: model,
        ...(account ? { account } : {}),
        ...(blocked ? { blocked } : {}),
        ...(refreshError ? { refreshError } : {}),
      });
    }
  }
  return groupModels([...new Set(all.map((o) => o.model))]).map((family) => ({
    key: family.key,
    label: family.label,
    options: family.models.flatMap((model) => all.filter((o) => o.model === model)),
  }));
}

/** Validates a new worker choice against the exact node/login catalog before creating one. */
export function workerSelectionProblem(
  plugin: PluginInfo | undefined,
  account: string | undefined,
  model: string | null | undefined,
  effort: string | undefined,
  accounts: readonly AccountQuota[],
  node?: string | null,
): SelectionProblem | undefined {
  if (!plugin) {
    return { code: "missing-plugin", reason: "找不到执行者所属的厂商模型目录，请重新选择执行者。" };
  }
  const logins = accounts.filter(
    (a) => a.account.provider === plugin.name && (node === undefined || sameNode(a.node, node)),
  );
  if (account) {
    const found = logins.find((a) => a.account.id === account);
    if (!found) {
      return {
        code: "missing-login",
        reason: `已保存的执行登录「${account}」已不可用，请重新选择账号和模型。`,
        ...(model ? { model } : {}),
      };
    }
    if (!found.status.logged_in) {
      return {
        code: "missing-login",
        reason: `已保存的执行登录「${account}」已退出登录，请重新选择账号和模型。`,
        ...(model ? { model } : {}),
      };
    }
  }
  const quota = account
    ? logins.find((a) => a.account.id === account)
    : logins.length === 1
      ? logins[0]
      : undefined;
  return validateSelection(accountCatalogView(plugin, quota, node), model ?? null, effort);
}

/**
 * "Sonnet 5.5", plus the plugin when another plugin offers a model of the same name: the
 * person must be able to tell the two apart rather than have one guessed for them.
 */
export function workerModelLabel(
  option: WorkerModelOption,
  all: readonly WorkerModelOption[],
  accounts: readonly AccountQuota[] = [],
  plugins?: readonly PluginInfo[],
): string {
  const shared = all.some((o) => o.model === option.model && o.plugin !== option.plugin);
  const label = option.modelInfo?.name ?? modelDisplay(option.plugin, option.model, accounts, option.account).label;
  const pluginInfo = plugins?.find((p) => p.name === option.plugin);
  return shared ? `${label} · ${vendorLabel(option.plugin, pluginInfo)}` : label;
}

/**
 * The `<option>` value for a model: plugin, real model ID plus the bound login and node. A
 * pick made by this GUI keeps its exact scope even after the account list refreshes.
 */
export function modelPickValue(plugin: string, model: string, account?: string, node?: string): string {
  const head = `model:${encodeURIComponent(plugin)}/${encodeURIComponent(model)}`;
  if (account === undefined && node === undefined) return head;
  const query = new URLSearchParams();
  query.set("account", account ?? "");
  query.set("node", node ?? "");
  return `${head}?${query.toString()}`;
}

export type ImportedWorkerPlan = {
  lead: { plugin: string; model: string; account?: string };
  worker: { plugin: string; model: string; account?: string };
};

/**
 * The new executor a Work derives from an imported session: the imported lead's plugin and
 * login, on the cheaper sibling of its model. Used both for the pre-import check (from the
 * importable session) and again after the async import returns (from the real agent's login
 * and the catalog at that moment), so a catalog change during import cannot slip past.
 */
export function importedWorkerPlan(
  lead: { plugin: string; model?: string | null; account?: string },
  plugins: readonly PluginInfo[],
  accounts: readonly AccountQuota[],
  node?: string | null,
  effort?: string,
): { plan?: ImportedWorkerPlan; problem?: SelectionProblem } {
  const plugin = plugins.find((p) => p.name === lead.plugin);
  if (!plugin) {
    return {
      problem: {
        code: "missing-plugin",
        reason: `找不到导入会话所属的厂商「${lead.plugin}」的模型目录，请重新选择模型或重试刷新模型目录。`,
      },
    };
  }
  const view = catalogForAgent(plugin, { plugin: lead.plugin, node }, lead.account, accounts);
  if (!view) {
    return {
      problem: {
        code: "missing-plugin",
        reason: `找不到导入会话所属的厂商「${lead.plugin}」的模型目录，请重新选择模型或重试刷新模型目录。`,
      },
    };
  }
  if (view.loginMissing) {
    return {
      problem: {
        code: "missing-login",
        reason: view.problem ?? `已保存的执行登录「${lead.account ?? ""}」已不可用，请重新选择账号和模型。`,
      },
    };
  }
  if (view.stale) {
    return {
      problem: {
        code: "stale-catalog",
        reason: view.problem ?? "模型目录与账号模型数据的版本不一致，正在重新读取，请稍后重试或重新选择。",
      },
    };
  }
  const models = view.models.map((model) => model.id);
  if (!models.length) {
    return {
      problem: {
        code: "empty-catalog",
        reason: "导入会话所在登录没有可派生的执行者模型，请重新选择模型或会话。",
      },
    };
  }
  const leadModel = lead.model ?? models[0];
  const workerModel = workerModelFor(models, leadModel || models[0]);
  if (!workerModel) {
    return {
      problem: {
        code: "empty-catalog",
        reason: "导入会话所在登录没有可派生的执行者模型，请重新选择模型或会话。",
      },
    };
  }
  const problem = validateSelection(view, workerModel, effort);
  if (problem) return { problem };
  return {
    plan: {
      lead: { plugin: lead.plugin, model: leadModel, ...(lead.account ? { account: lead.account } : {}) },
      worker: { plugin: lead.plugin, model: workerModel, ...(lead.account ? { account: lead.account } : {}) },
    },
  };
}

/** The template or override a Work would use for its new executor. */
export type WorkerTemplateLike = { name?: string; plugin: string; model?: string | null; config: unknown };
export type WorkerOverrideLike = { model: string | null; effort: string };

/**
 * Validates the new executor a Work derives from an imported session against one catalog
 * snapshot (the pre-import snapshot and the post-import snapshot both go through here).
 */
export function importedWorkerSelectionProblem(input: {
  lead: { plugin: string; model?: string | null; account?: string; name?: string };
  plugins: readonly PluginInfo[];
  accounts: readonly AccountQuota[];
  node?: string | null;
  chosenWorker?: WorkerTemplateLike;
  workerOverride?: WorkerOverrideLike;
}): SelectionProblem | undefined {
  const { lead, plugins, accounts, node, chosenWorker, workerOverride } = input;
  // The imported conversation keeps its original model. Only derive an automatic
  // worker if no explicit target supersedes it.
  if (workerOverride) {
    const pluginName = chosenWorker?.plugin ?? lead.plugin;
    const account = chosenWorker ? accountOf(chosenWorker) : lead.account;
    if (!chosenWorker && !workerOverride.model) {
      return { code: "missing-model", reason: "请重新选择执行者模型。" };
    }
    return workerSelectionProblem(
      plugins.find((p) => p.name === pluginName),
      account,
      workerOverride.model,
      workerOverride.effort,
      accounts,
      node,
    );
  }
  if (!chosenWorker) return importedWorkerPlan(lead, plugins, accounts, node).problem;
  const plugin = plugins.find((p) => p.name === chosenWorker.plugin);
  const view = catalogForAgent(plugin, chosenWorker, accountOf(chosenWorker), accounts);
  return validateSelection(view, chosenWorker.model, effortOf(chosenWorker.config));
}

/**
 * The pre-import readiness check Home runs before touching the Hub for a Work. For an
 * imported session it also validates the determinable derived executor scope (its plugin,
 * login and model plan) so a pending/failed vendor re-read or an empty/removed model prevents
 * the import (and any Worker/Run write) up front.
 */
export function workSubmitPreflight(input: {
  sources: SelectionGateSources;
  plugins?: readonly string[];
  importedLead?: { plugin: string; model?: string | null; account?: string; name?: string };
  chosenWorker?: WorkerTemplateLike;
  workerOverride?: WorkerOverrideLike;
  node?: string | null;
}): { ok: boolean; error?: string } {
  const generic = selectionGateProblem(input.sources);
  if (generic) return { ok: false, error: generic };
  const names = [
    ...new Set([
      ...(input.importedLead ? [input.importedLead.plugin] : []),
      ...(input.workerOverride && input.chosenWorker ? [input.chosenWorker.plugin] : []),
      ...(input.plugins ?? []),
    ]),
  ];
  for (const name of names) {
    const reason = selectionGateProblem(input.sources, name);
    if (reason) return { ok: false, error: reason };
  }
  if (input.importedLead) {
    const problem = importedWorkerSelectionProblem({
      lead: input.importedLead,
      plugins: input.sources.plugins ?? [],
      accounts: input.sources.accounts ?? [],
      node: input.node,
      ...(input.chosenWorker ? { chosenWorker: input.chosenWorker } : {}),
      ...(input.workerOverride ? { workerOverride: input.workerOverride } : {}),
    });
    if (problem) {
      return { ok: false, error: `${problem.reason} 请在「选项」中重新选择执行者或模型。` };
    }
  }
  return { ok: true };
}

export async function importLeadAndDeriveWorker<
  L extends { plugin: string; model?: string | null; config?: unknown; name?: string },
>(input: {
  importLead: () => Promise<L>;
  readSources: () => SelectionGateSources;
  pluginChecks?: () => string[];
  chosenWorker?: WorkerTemplateLike;
  workerOverride?: WorkerOverrideLike;
  node?: string | null;
}): Promise<
  | { ok: true; lead: L; sources: SelectionGateSources; plan?: ImportedWorkerPlan }
  | { ok: false; error: string; lead?: L; sources?: SelectionGateSources }
> {
  const current = captureSubmissionScope(input.node, () => input.readSources().node);
  if (!current()) return { ok: false, error: submissionScopeChanged };
  const lead = await input.importLead();
  if (!current()) return { ok: false, error: submissionScopeChanged };
  const sources = input.readSources();
  const generic = selectionGateProblem(sources);
  if (generic) return { ok: false, error: generic, lead, sources };
  const pluginsToCheck = new Set([lead.plugin, ...(input.pluginChecks?.() ?? [])]);
  if (input.workerOverride && input.chosenWorker) pluginsToCheck.add(input.chosenWorker.plugin);
  for (const plugin of pluginsToCheck) {
    const reason = selectionGateProblem(sources, plugin);
    if (reason) return { ok: false, error: reason, lead, sources };
  }
  const leadShape = {
    plugin: lead.plugin,
    model: lead.model ?? null,
    account: accountOf({ config: lead.config }),
    ...(lead.name ? { name: lead.name } : {}),
  };
  const problem = importedWorkerSelectionProblem({
    lead: leadShape,
    plugins: sources.plugins ?? [],
    accounts: sources.accounts ?? [],
    node: input.node,
    chosenWorker: input.chosenWorker,
    workerOverride: input.workerOverride,
  });
  if (problem) {
    return {
      ok: false,
      error: `${problem.reason} 请在「选项」中重新选择执行者或模型。`,
      lead,
      sources,
    };
  }
  const plan = input.chosenWorker || input.workerOverride
    ? undefined
    : importedWorkerPlan(leadShape, sources.plugins ?? [], sources.accounts ?? [], input.node).plan;
  return { ok: true, lead, sources, ...(plan ? { plan } : {}) };
}

/** The plugin, model, login and node a pick names; `undefined` when it is not a model pick. */
export function parseModelPick(value: string): WorkerPick | undefined {
  const prefix = "model:";
  if (!value.startsWith(prefix)) return undefined;
  const rest = value.slice(prefix.length);
  const q = rest.indexOf("?");
  const path = q >= 0 ? rest.slice(0, q) : rest;
  const at = path.indexOf("/");
  if (at <= 0 || at === path.length - 1) return undefined;
  let plugin: string;
  let model: string;
  try {
    plugin = decodeURIComponent(path.slice(0, at));
    model = decodeURIComponent(path.slice(at + 1));
  } catch {
    return undefined;
  }
  if (!plugin || !model) return undefined;
  if (q < 0) return { plugin, model };
  const query = new URLSearchParams(rest.slice(q + 1));
  const hasAccount = query.has("account");
  const hasNode = query.has("node");
  const account = query.get("account") || undefined;
  const node = query.get("node") || undefined;
  return {
    plugin,
    model,
    ...(account ? { account } : {}),
    ...(node ? { node } : {}),
    ...(hasAccount || hasNode ? { bound: true } : {}),
  };
}

/** The plugin, model and login a new worker for `model` runs on; never the lead's account unless
 * the model's plugin is the lead's too. */
export function workerTarget(plugin: string, model: string, accounts: readonly AccountQuota[], lead?: LeadRef): WorkerTarget {
  const account = loginFor(plugin, accounts, lead);
  return { plugin, model, ...(account ? { account } : {}) };
}

/**
 * The target an existing pick resolves to. A bound pick keeps its captured node/login/model
 * even when that login is now gone; it never silently moves to another login that offers the
 * same model ID. Legacy picks without a binding keep the old login lookup.
 */
export function workerPickTarget(
  pick: WorkerPick,
  accounts: readonly AccountQuota[],
  lead?: LeadRef,
  node?: string | null,
): WorkerTarget {
  if (pick.bound) {
    return {
      plugin: pick.plugin,
      model: pick.model,
      ...(pick.account ? { account: pick.account } : {}),
      ...(pick.node ? { node: pick.node } : {}),
    };
  }
  const target = workerTarget(pick.plugin, pick.model, accounts, lead);
  return { ...target, ...(node ? { node } : {}) };
}

export type WorkerScope = {
  node?: string;
  workspace?: string;
  session?: string;
  workerId?: string;
  plugin?: string;
  account?: string;
  leadKind?: "agent" | "model";
  leadId?: string;
};

/** Identity of the user-chosen Worker scope; catalog-derived model IDs are deliberately absent. */
export function workerScopeKey(scope: WorkerScope): string {
  return JSON.stringify([
    scope.node ?? "",
    scope.workspace ?? "",
    scope.session ?? "",
    scope.workerId ?? "",
    scope.plugin ?? "",
    scope.account ?? "",
    scope.leadKind ?? "",
    scope.leadId ?? "",
  ]);
}

/** A manual Worker model/effort choice survives catalog refreshes within the same scope. */
export function retainedWorkerChoice(
  draft: { key: string; choice: ReasoningChoice } | undefined,
  key: string,
): ReasoningChoice | undefined {
  return draft && draft.key === key ? draft.choice : undefined;
}

/** The `POST /v1/agents` body for a new worker on `target`, in the run's checkout. */
export function workerAgentRequest(target: WorkerTarget, cwd: string): CreateAgentRequest {
  return {
    plugin: target.plugin,
    driver: null,
    model: target.model,
    role: "worker",
    cwd,
    config: target.account ? { account: target.account } : {},
    profile: { display_name: null, title: "Worker", avatar: null, avatar_image: null, color: null, persona: null },
    ...(target.node ? { node: target.node } : {}),
  };
}

export type ReasoningChoice = { model: string | null; effort: string };

/** A task-specific template preserves the worker's persona/config without changing it. */
export function reasoningWorkerRequest(
  template: Agent | CreateAgentRequest,
  cwd: string,
  choice: ReasoningChoice,
  plugin?: Pick<PluginInfo, "reasoning_mode" | "efforts_by_model"> | null,
): CreateAgentRequest {
  const config = template.config && typeof template.config === "object" && !Array.isArray(template.config) ? { ...template.config } : {};
  const mode = reasoningModeOf(plugin);
  const modelEfforts =
    choice.model && plugin?.efforts_by_model && Object.prototype.hasOwnProperty.call(plugin.efforts_by_model, choice.model)
      ? plugin.efforts_by_model[choice.model]
      : undefined;
  const modelRefusesEffort = modelEfforts !== undefined && modelEfforts.length === 0;
  const suffixedHybrid = mode === "hybrid" && !!choice.model && !!cursorMode(choice.model).effort;
  if (choice.effort && !isVariantsOnly(mode) && !suffixedHybrid && !modelRefusesEffort) config.effort = choice.effort;
  else delete config.effort;
  return {
    plugin: template.plugin, driver: template.driver, model: choice.model, role: "worker", cwd, config,
    profile: { ...template.profile, display_name: null },
  };
}
