// One account-aware view of the model catalog, shared by Chat, Work, session switching,
// `/model` and both review pickers. The node and login are always part of the scope; a known
// empty list stays empty and never falls back to another login or the plugin's aggregate list.
// Pure and tested without a browser (accountCatalog.test.ts).

import type { AccountQuota } from "@bindings/AccountQuota";
import type { ModelInfo } from "@bindings/ModelInfo";
import type { PluginInfo } from "@bindings/PluginInfo";
import { accountOf, effortOf, prettyModel } from "./models.ts";
import { currentConnectionScope } from "./connectionScope.ts";

export type CatalogModel = {
  /** The real request ID. Aliases are never stored or submitted in its place. */
  id: string;
  name: string;
  description?: string | null;
  /** Explicit per-model effort report; `[]` means the vendor explicitly supports none. */
  efforts?: string[];
  /** Effective levels shown to a new selection; empty when none are known/offered. */
  effortLevels: string[];
  /** True when the levels above are a known report (including an explicit empty list). */
  effortKnown: boolean;
  /** Explicit image capability; false is a restriction, undefined is unknown. */
  image?: boolean;
  contextWindow?: number | null;
  creditMultiplier?: number;
  /** Display-only aliases from the same scope. Never used to resolve a saved ID. */
  aliases: string[];
};

export type CatalogView = {
  /** Plugin name (e.g. `codex`). */
  plugin: string;
  /** The original plugin metadata. */
  info: PluginInfo;
  /** Normalized execution node key (`local` for the centre). */
  node: string;
  /** Login ID, when the scope is bound to one. */
  account?: string;
  /** An explicit account from a saved choice no longer exists on this node. */
  loginMissing: boolean;
  pluginRevision?: string;
  accountRevision?: string;
  /** Plugin and account revisions disagree: do not mix two generations. */
  stale: boolean;
  /** The model list is authoritative (a known empty list stays empty). */
  known: boolean;
  source: "account" | "account-unknown" | "pinned" | "plugin";
  models: CatalogModel[];
  /** Plugin-shaped view carrying the scoped models and explicit per-model efforts. */
  reasoning: PluginInfo;
  /** Why this scope cannot be used, when it cannot. */
  problem?: string;
};

export type SelectionProblem = {
  code:
    | "missing-plugin"
    | "missing-login"
    | "stale-catalog"
    | "empty-catalog"
    | "missing-model"
    | "unsupported-effort";
  reason: string;
  model?: string;
  effort?: string;
};

export type CatalogForAgentOptions = {
  /** False until `/v1/quota` has answered; avoids flagging saved logins before the list loads. */
  accountsLoaded?: boolean;
};

export function nodeKey(node?: string | null): string {
  const value = node?.trim();
  return !value || value.toLowerCase() === "local" ? "local" : value;
}

export function sameNode(a?: string | null, b?: string | null): boolean {
  return nodeKey(a) === nodeKey(b);
}

export function accountsForNode(accounts: readonly AccountQuota[], node?: string | null): AccountQuota[] {
  return accounts.filter((account) => sameNode(account.node, node));
}

function hasOwn<T extends object>(value: T | undefined, key: PropertyKey): boolean {
  return !!value && Object.prototype.hasOwnProperty.call(value, key);
}

function explicitEfforts(row: Pick<ModelInfo, "efforts"> | undefined): string[] | undefined {
  if (!hasOwn(row, "efforts")) return undefined;
  const value = row!.efforts;
  return Array.isArray(value) ? [...value] : undefined;
}

function explicitImage(row: Pick<ModelInfo, "image"> | undefined): boolean | undefined {
  if (!hasOwn(row, "image")) return undefined;
  return typeof row!.image === "boolean" ? row!.image : undefined;
}

function pluginEfforts(plugin: PluginInfo, id: string): string[] | undefined {
  if (!hasOwn(plugin.efforts_by_model ?? {}, id)) return undefined;
  const value = plugin.efforts_by_model[id];
  return Array.isArray(value) ? [...value] : undefined;
}

function cleanName(name: string | null | undefined, id: string): string | undefined {
  const value = name?.trim();
  return value && value !== id ? value : undefined;
}

function cleanAliases(...sources: (readonly string[] | null | undefined)[]): string[] {
  const seen = new Set<string>();
  for (const source of sources) {
    for (const alias of source ?? []) {
      if (typeof alias === "string" && alias && !seen.has(alias)) seen.add(alias);
    }
  }
  return [...seen];
}

function shownIds(plugin: PluginInfo, ids: readonly string[]): string[] {
  if (!plugin.shown) return [...ids];
  const shown = new Set(plugin.shown);
  return ids.filter((id) => shown.has(id));
}

/**
 * IDs that were confirmed against an authoritative catalog (an active model package or a
 * known login) for one connection/node/plugin/login scope. When a later rollback or removal
 * turns the scope back into an "unknown" legacy catalog, a saved ID that was confirmed there
 * is known to have been removed rather than being an old-Hub custom ID.
 *
 * Only the confirmed real IDs are remembered — no display names, capabilities or catalog
 * dumps — and the small map is persisted so closing and reopening the interface keeps the
 * evidence. Legacy custom IDs never confirmed by an authoritative catalog are not written and
 * remain usable. Tested in accountCatalog.test.ts.
 */
const CONFIRMED_STORAGE_KEY = "crossagents.confirmedModels.v1";

type ConfirmedMap = Map<string, Set<string>>;
let confirmedModels: ConfirmedMap | undefined;

function confirmationStorage(): Pick<Storage, "getItem" | "setItem"> | undefined {
  try {
    const store = (globalThis as { localStorage?: Pick<Storage, "getItem" | "setItem"> }).localStorage;
    return store && typeof store.getItem === "function" && typeof store.setItem === "function"
      ? store
      : undefined;
  } catch {
    return undefined;
  }
}

function loadConfirmedModels(): ConfirmedMap {
  if (confirmedModels) return confirmedModels;
  const map: ConfirmedMap = new Map();
  try {
    const raw = confirmationStorage()?.getItem(CONFIRMED_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : undefined;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!Array.isArray(value)) continue;
        const ids = value.filter((id): id is string => typeof id === "string" && !!id);
        if (ids.length) map.set(key, new Set(ids));
      }
    }
  } catch {
    // Unreadable storage behaves like a fresh interface.
  }
  confirmedModels = map;
  return map;
}

function persistConfirmedModels(map: ConfirmedMap): void {
  const store = confirmationStorage();
  if (!store) return;
  try {
    const out: Record<string, string[]> = {};
    for (const [key, ids] of map) {
      if (ids.size) out[key] = [...ids].sort();
    }
    store.setItem(CONFIRMED_STORAGE_KEY, JSON.stringify(out));
  } catch {
    // Storage may be full or unavailable; the in-memory record still works for this page.
  }
}

function confirmedKey(view: CatalogView): string {
  return JSON.stringify([currentConnectionScope(), view.node, view.plugin, view.account ?? ""]);
}

function noteConfirmedModel(view: CatalogView, id: string): void {
  if (!view.known || !id) return;
  const map = loadConfirmedModels();
  const key = confirmedKey(view);
  let ids = map.get(key);
  if (!ids) {
    ids = new Set();
    map.set(key, ids);
  }
  if (ids.has(id)) return;
  ids.add(id);
  persistConfirmedModels(map);
}

/** Records a confirmed real ID for this selection's connection/node/plugin/login scope. */
export function rememberConfirmedModel(view: CatalogView | undefined, id: string | null | undefined): void {
  if (!view || !id) return;
  noteConfirmedModel(view, id);
}

function wasConfirmedModel(view: CatalogView, id: string): boolean {
  return !!loadConfirmedModels().get(confirmedKey(view))?.has(id);
}

/** Test seam: forgets the in-memory view of confirmations, as a page reload would. */
export function resetConfirmedModelsForTest(): void {
  confirmedModels = undefined;
}

/** Test seam: also removes the persisted confirmation metadata. */
export function clearConfirmedModelsStorageForTest(): void {
  confirmedModels = undefined;
  try {
    (confirmationStorage() as (Pick<Storage, "getItem" | "setItem"> & { removeItem?: (key: string) => void }) | undefined)
      ?.removeItem?.(CONFIRMED_STORAGE_KEY);
  } catch {
    // Nothing persisted.
  }
}

function hasActiveModelPackage(plugin: PluginInfo): boolean {
  // Hub publishes `model_details` only for an installed/active model package; a built-in
  // `model_revision` alone (snapshot without payload) must keep the legacy custom-ID path.
  return plugin.model_details !== undefined;
}

function filterReported(ids: readonly string[], reported: readonly string[]): string[] {
  const allowed = new Set(reported);
  return ids.filter((id) => allowed.has(id));
}

function resolveIds(plugin: PluginInfo, account: AccountQuota | undefined): {
  ids: string[];
  known: boolean;
  source: CatalogView["source"];
} {
  const activePackage = hasActiveModelPackage(plugin);
  // A non-empty local list (config.toml / directory) pins the selection. The current login's
  // effective list filters pinned items — Hub keeps legal custom pins in it and drops explicitly
  // denied ones — while preserving the configured pinned order. A known empty account stays
  // empty. Old Hubs without an effective generation keep the pinned list unchanged.
  if (plugin.models_pinned) {
    const pinned = [...plugin.models];
    if (account) {
      if (account.models_known === true && account.models.length === 0) {
        return { ids: [], known: true, source: "pinned" };
      }
      const reported = account.models.map((model) => model.id);
      if (activePackage) {
        return { ids: filterReported(pinned, reported), known: true, source: "pinned" };
      }
      if (account.models_known === true && reported.length > 0) {
        return { ids: filterReported(pinned, reported), known: true, source: "pinned" };
      }
    }
    return { ids: pinned, known: true, source: "pinned" };
  }
  if (account) {
    // An installed model package makes the Hub's per-login response authoritative even while
    // discovery is still unknown: it is the effective fallback catalog, so an absent saved ID
    // was removed or is unavailable rather than a legacy custom ID.
    if (account.models_known === true || activePackage) {
      const legal = account.models.map((model) => model.id);
      const filtered = shownIds(plugin, legal);
      // A settings filter that leaves nothing falls back to the legal set, never the plugin
      // aggregate. A known/effective empty set stays empty.
      return { ids: filtered.length ? filtered : legal, known: true, source: "account" };
    }
    if (account.models.length > 0) {
      const reported = account.models.map((model) => model.id);
      const filtered = shownIds(plugin, reported);
      return { ids: filtered.length ? filtered : reported, known: false, source: "account-unknown" };
    }
  }
  // Without a managed login row, only an active package's published catalog is authoritative:
  // an absent saved ID was removed or is invalid and must be reselected. A built-in
  // `model_revision` with no package keeps the legacy fallback that accepts custom IDs.
  return { ids: [...plugin.models], known: activePackage, source: "plugin" };
}

function modelOf(
  plugin: PluginInfo,
  account: AccountQuota | undefined,
  id: string,
): CatalogModel {
  const accountRow = account?.models.find((model) => model.id === id);
  // `plugin.model_details` and `plugin.efforts_by_model` are the Hub's cross-login aggregate:
  // they cannot prove a field applies to the selected login. A bound login therefore uses only
  // its same-login ModelInfo, plus the vendor-level default effort list (a protocol fallback).
  // Unbound/default scopes keep the plugin-level fallback. Missing bound fields stay unknown.
  const detailRow = account ? undefined : plugin.model_details?.find((model) => model.id === id);
  const explicit =
    explicitEfforts(accountRow) ?? explicitEfforts(detailRow) ?? (account ? undefined : pluginEfforts(plugin, id));
  const vendorLevels = Array.isArray(plugin.efforts) ? plugin.efforts : [];
  const effortLevels = explicit ?? vendorLevels;
  const effortKnown = explicit !== undefined || vendorLevels.length > 0;
  const name =
    cleanName(accountRow?.name, id) ??
    cleanName(detailRow?.name, id) ??
    prettyModel(id);
  const description = accountRow?.description ?? detailRow?.description ?? undefined;
  const image = explicitImage(accountRow) ?? explicitImage(detailRow);
  const contextWindow = accountRow?.context_window ?? detailRow?.context_window ?? undefined;
  const creditMultiplier = accountRow?.credit_multiplier ?? detailRow?.credit_multiplier;
  const aliases = cleanAliases(accountRow?.aliases, detailRow?.aliases);
  return {
    id,
    name,
    ...(description !== undefined ? { description } : {}),
    ...(explicit !== undefined ? { efforts: explicit } : {}),
    effortLevels: [...effortLevels],
    effortKnown,
    ...(image !== undefined ? { image } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(creditMultiplier !== undefined ? { creditMultiplier } : {}),
    aliases,
  };
}

/** Builds the effective view for a plugin scope (optionally bound to one login on a node). */
export function accountCatalogView(
  plugin: PluginInfo | undefined,
  account: AccountQuota | undefined,
  node?: string | null,
): CatalogView | undefined {
  if (!plugin) return undefined;
  const { ids, known, source } = resolveIds(plugin, account);
  const models = ids.map((id) => modelOf(plugin, account, id));
  const effortsByModel: Record<string, string[]> = {};
  for (const model of models) {
    if (model.efforts !== undefined) effortsByModel[model.id] = [...model.efforts];
  }
  const pluginRevision = plugin.model_revision;
  const accountRevision = account?.model_revision;
  const stale = !!(pluginRevision && accountRevision && pluginRevision !== accountRevision);
  const reasoning: PluginInfo = {
    ...plugin,
    models: models.map((model) => model.id),
    efforts_by_model: effortsByModel,
  };
  return {
    plugin: plugin.name,
    info: plugin,
    node: nodeKey(node),
    ...(account ? { account: account.account.id } : {}),
    loginMissing: false,
    ...(pluginRevision ? { pluginRevision } : {}),
    ...(accountRevision ? { accountRevision } : {}),
    stale,
    known,
    source,
    models,
    reasoning,
    ...(stale
      ? { problem: "模型目录与账号模型数据的版本不一致，正在重新读取，请稍后重试或重新选择。" }
      : {}),
  };
}

/**
 * Wraps the shared session-catalog semantics for an agent: the explicit login wins; otherwise
 * a login that names this agent, or the sole login of that provider on the same node.
 */
export function catalogForAgent(
  plugin: PluginInfo | undefined,
  agent: { name?: string; plugin: string; node?: string | null },
  account: string | undefined,
  accounts: readonly AccountQuota[],
  options: CatalogForAgentOptions = {},
): CatalogView | undefined {
  if (!plugin) return undefined;
  const logins = accounts.filter(
    (entry) => entry.account.provider === agent.plugin && sameNode(entry.node, agent.node),
  );
  const accountsLoaded = options.accountsLoaded ?? true;
  if (account) {
    const login = logins.find((entry) => entry.account.id === account);
    if (!login) {
      if (!accountsLoaded) return accountCatalogView(plugin, undefined, agent.node);
      const base = accountCatalogView(plugin, undefined, agent.node)!;
      return {
        ...base,
        account,
        loginMissing: true,
        known: true,
        source: "account",
        models: [],
        reasoning: { ...plugin, models: [], efforts_by_model: {} },
        problem: `已保存的登录「${account}」已不可用，请重新选择账号和模型。`,
      };
    }
    return accountCatalogView(plugin, login, agent.node);
  }
  const bound =
    logins.find((entry) => agent.name && entry.agents.includes(agent.name)) ??
    (logins.length === 1 ? logins[0] : undefined);
  return accountCatalogView(plugin, bound, agent.node);
}

export type LoginGroup = {
  /** Login quota record; absent for the vendor's own/default login. */
  quota?: AccountQuota;
  login?: AccountQuota["account"];
  view: CatalogView;
};

/** One group per login of a plugin (or one unbound group when no managed login exists). */
export function loginGroups(
  plugin: PluginInfo,
  accounts: readonly AccountQuota[],
  node?: string | null,
): LoginGroup[] {
  const own = accounts.filter((entry) => entry.account.provider === plugin.name);
  if (!own.length) return [{ view: accountCatalogView(plugin, undefined, node)! }];
  return own.map((quota) => ({
    quota,
    login: quota.account,
    view: accountCatalogView(plugin, quota, node)!,
  }));
}

/**
 * The first pickable model on one node. Each login's authoritative list is respected: a known
 * empty login offers nothing (never the plugin's aggregate list), stale or missing-login
 * scopes are skipped, and only when no managed login exists does the vendor fallback apply.
 * Callers still gate new selections on the plugin/quota snapshots being loaded first.
 */
export function firstOfferedModel(
  plugins: readonly PluginInfo[],
  accounts: readonly AccountQuota[],
  node?: string | null,
): { plugin: string; model: string; account?: string } | undefined {
  const scoped = accounts.filter((account) => sameNode(account.node, node));
  for (const plugin of plugins) {
    for (const group of loginGroups(plugin, scoped, node)) {
      if (!group.view || group.view.stale || group.view.loginMissing) continue;
      const model = group.view.models[0];
      if (model) {
        return {
          plugin: plugin.name,
          model: model.id,
          ...(group.login ? { account: group.login.id } : {}),
        };
      }
    }
  }
  return undefined;
}

export function findModel(view: CatalogView | undefined, id: string | null | undefined): CatalogModel | undefined {
  if (!view || !id) return undefined;
  return view.models.find((model) => model.id === id);
}

export function modelCapabilitySummary(model: CatalogModel): string {
  const parts: string[] = [];
  if (model.contextWindow) parts.push(`${Math.round(model.contextWindow / 1000)}k 上下文`);
  if (model.image === false) parts.push("不支持图片");
  else if (model.image === true) parts.push("支持图片");
  if (model.effortKnown) {
    parts.push(model.effortLevels.length ? `推理档位：${model.effortLevels.join("/")}` : "无推理档位");
  }
  return parts.join(" · ");
}

/** The menu sub-line: the real ID, display-only aliases and explicit restrictions. */
export function modelSubText(model: CatalogModel): string {
  const parts = [model.id];
  if (model.aliases.length) parts.push(`别名 ${model.aliases.join(" / ")}`);
  if (model.image === false) parts.push("不支持图片");
  if (model.efforts !== undefined && model.efforts.length === 0) parts.push("无推理档位");
  return parts.join(" · ");
}

/** What a menu search matches: real ID, display name, aliases and description. */
export function modelSearchText(model: CatalogModel): string {
  return [model.id, model.name, model.aliases.join(" "), model.description ?? ""].join(" ").toLowerCase();
}

/** Validates a saved or explicitly chosen model/effort against one scope. */
export function validateSelection(
  view: CatalogView | undefined,
  model: string | null | undefined,
  effort?: string | null,
): SelectionProblem | undefined {
  if (!view) {
    return { code: "missing-plugin", reason: "找不到这个厂商的模型目录，请重新选择模型。" };
  }
  if (view.loginMissing) {
    return {
      code: "missing-login",
      reason: view.problem ?? `已保存的登录「${view.account ?? ""}」已不可用，请重新选择账号和模型。`,
      ...(model ? { model } : {}),
    };
  }
  if (view.stale) {
    return {
      code: "stale-catalog",
      reason: view.problem ?? "模型目录与账号模型数据的版本不一致，正在重新读取，请稍后重试或重新选择。",
      ...(model ? { model } : {}),
    };
  }
  if (!model) return undefined;
  const entry = findModel(view, model);
  if (!entry) {
    if (view.known) {
      if (view.models.length === 0) {
        return {
          code: "empty-catalog",
          reason: "这个登录已确认没有可用的模型，请重新选择账号或模型。",
          model,
        };
      }
      return {
        code: "missing-model",
        reason: `模型「${model}」已不可用（可能已移除或当前登录不支持），请重新选择模型。`,
        model,
      };
    }
    // An ID that was confirmed from a model package or a known login, then removed when the
    // catalog fell back to a legacy/unknown generation, is not an old custom ID.
    if (wasConfirmedModel(view, model)) {
      return {
        code: "missing-model",
        reason: `模型「${model}」已从模型包中移除或不再提供，请重新选择模型。`,
        model,
      };
    }
    // Legacy/unknown catalogs keep allowing an unenumerated custom ID.
    return undefined;
  }
  // Seeing a model in an authoritative catalog confirms it for this scope; remember it so a
  // later rollback cannot quietly accept it as a legacy custom ID.
  noteConfirmedModel(view, model);
  if (effort && entry.effortKnown && !entry.effortLevels.includes(effort)) {
    return {
      code: "unsupported-effort",
      reason: `模型「${entry.name || entry.id}」不支持推理档位「${effort}」，请重新选择推理档位或清除该档位。`,
      model,
      effort,
    };
  }
  return undefined;
}

export type SearchHit = { model: CatalogModel; rank: number; index: number };

/** Ranked search: exact ID, exact name/alias, prefix, then substring/description. */
export function searchModels(view: CatalogView | undefined, query: string): SearchHit[] {
  if (!view) return [];
  const q = query.trim().toLowerCase();
  if (!q) return view.models.map((model, index) => ({ model, rank: 0, index }));
  const hits: SearchHit[] = [];
  view.models.forEach((model, index) => {
    const id = model.id.toLowerCase();
    const name = model.name.toLowerCase();
    const aliases = model.aliases.map((alias) => alias.toLowerCase());
    const pretty = prettyModel(model.id).toLowerCase();
    let rank = -1;
    if (id === q) rank = 0;
    else if (name === q || aliases.includes(q)) rank = 1;
    else if (id.startsWith(q) || name.startsWith(q) || aliases.some((alias) => alias.startsWith(q))) rank = 2;
    else if (id.includes(q) || name.includes(q) || pretty.includes(q) || aliases.some((alias) => alias.includes(q))) rank = 3;
    else if ((model.description ?? "").toLowerCase().includes(q)) rank = 4;
    if (rank >= 0) hits.push({ model, rank, index });
  });
  return hits.sort((a, b) => a.rank - b.rank || a.index - b.index);
}

export type ModelQueryResolution =
  | { kind: "exact"; model: CatalogModel }
  /** Ambiguous or fuzzy hits: the person must confirm one of the listed real IDs. */
  | { kind: "choose"; hits: SearchHit[] }
  | { kind: "none" };

/**
 * Resolves `/model <query>` without guessing. Only a unique exact real ID runs immediately;
 * aliases, display names, fuzzy matches, shared descriptions and multiple targets are search
 * hints and must be confirmed from the displayed real IDs.
 */
export function resolveModelQuery(view: CatalogView | undefined, query: string): ModelQueryResolution {
  if (!view) return { kind: "none" };
  const q = query.trim();
  if (!q) return { kind: "none" };
  const exactId = view.models.filter((model) => model.id === q);
  if (exactId.length === 1) return { kind: "exact", model: exactId[0] };
  if (exactId.length > 1) {
    return {
      kind: "choose",
      hits: exactId.map((model, index) => ({ model, rank: 0, index })),
    };
  }
  const hits = searchModels(view, q);
  if (!hits.length) return { kind: "none" };
  return { kind: "choose", hits };
}

export type ScopedCatalogGroup = {
  plugin: string;
  account?: string;
  view: CatalogView;
};

export type ScopedModelHit = {
  plugin: string;
  account?: string;
  model: CatalogModel;
  rank: number;
  index: number;
};

export type ScopedModelQuery =
  | { kind: "exact"; plugin: string; account?: string; model: CatalogModel }
  | { kind: "choose"; hits: ScopedModelHit[] }
  | { kind: "none" };

/**
 * `/model` across plugin/login groups. A unique exact real ID (not a shared display name,
 * description, alias or another login's copy) runs immediately; everything else opens the
 * candidate list so the person confirms the login and real ID.
 */
export function resolveScopedModelQuery(
  groups: readonly ScopedCatalogGroup[],
  query: string,
): ScopedModelQuery {
  const q = query.trim();
  if (!q) return { kind: "none" };
  const exact: ScopedModelHit[] = [];
  let order = 0;
  for (const group of groups) {
    if (!group.view || group.view.stale || group.view.loginMissing) continue;
    for (const model of group.view.models) {
      if (model.id === q) {
        exact.push({
          plugin: group.plugin,
          ...(group.account ? { account: group.account } : {}),
          model,
          rank: 0,
          index: order++,
        });
      }
    }
  }
  if (exact.length === 1) {
    const hit = exact[0];
    return {
      kind: "exact",
      plugin: hit.plugin,
      ...(hit.account ? { account: hit.account } : {}),
      model: hit.model,
    };
  }
  if (exact.length > 1) return { kind: "choose", hits: exact };
  const hits: ScopedModelHit[] = [];
  let groupOrder = 0;
  for (const group of groups) {
    const base = groupOrder++;
    if (!group.view || group.view.stale || group.view.loginMissing) continue;
    for (const hit of searchModels(group.view, q)) {
      hits.push({
        plugin: group.plugin,
        ...(group.account ? { account: group.account } : {}),
        model: hit.model,
        rank: hit.rank,
        index: base * 10_000 + hit.index,
      });
    }
  }
  if (!hits.length) return { kind: "none" };
  hits.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.plugin.localeCompare(b.plugin) ||
      (a.account ?? "").localeCompare(b.account ?? "") ||
      a.index - b.index,
  );
  return { kind: "choose", hits };
}

/**
 * Resolves an `@<token>` mention. Only a unique literally-equal real ID runs immediately.
 * Display names, aliases, case-only ID approximations, variant bases and IDs shared by
 * several logins are candidates that must be confirmed with the real ID and login.
 */
export function resolveMentionModelQuery(
  groups: readonly ScopedCatalogGroup[],
  token: string,
  matchesVariantBase?: (group: ScopedCatalogGroup, model: CatalogModel) => boolean,
): ScopedModelQuery {
  const raw = token.trim();
  if (!raw) return { kind: "none" };
  const wanted = raw.toLowerCase();
  const valid = groups.filter((group) => group.view && !group.view.stale && !group.view.loginMissing);
  const exact: ScopedModelHit[] = [];
  let order = 0;
  for (const group of valid) {
    for (const model of group.view.models) {
      if (model.id === raw) {
        exact.push({
          plugin: group.plugin,
          ...(group.account ? { account: group.account } : {}),
          model,
          rank: 0,
          index: order++,
        });
      }
    }
  }
  if (exact.length === 1) {
    const hit = exact[0];
    return {
      kind: "exact",
      plugin: hit.plugin,
      ...(hit.account ? { account: hit.account } : {}),
      model: hit.model,
    };
  }
  if (exact.length > 1) return { kind: "choose", hits: exact };
  const hits: ScopedModelHit[] = [];
  let groupOrder = 0;
  for (const group of valid) {
    const base = groupOrder++ * 10_000;
    group.view.models.forEach((model, index) => {
      const idApprox = model.id.toLowerCase() === wanted;
      const name = model.name.toLowerCase();
      const alias = model.aliases.some((item) => item.toLowerCase() === wanted);
      const nameHit = name === wanted;
      const variant = !idApprox && !alias && !nameHit && !!matchesVariantBase?.(group, model);
      if (idApprox || alias || nameHit || variant) {
        hits.push({
          plugin: group.plugin,
          ...(group.account ? { account: group.account } : {}),
          model,
          rank: idApprox ? 0 : alias || nameHit ? 1 : 2,
          index: base + index,
        });
      }
    });
  }
  if (!hits.length) return { kind: "none" };
  hits.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return { kind: "choose", hits };
}

/**
 * The image capability stored with an existing session's verified model binding, if any.
 * Bound sessions keep this across catalog refreshes; a newer catalog's same-ID limit does
 * not rewrite what the live session already negotiated.
 */
export function boundModelImage(config: unknown): boolean | undefined {
  if (!config || typeof config !== "object" || Array.isArray(config)) return undefined;
  const marker = (config as Record<string, unknown>)._vendor_model_v1;
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return undefined;
  const image = (marker as Record<string, unknown>).image;
  return typeof image === "boolean" ? image : undefined;
}

/** Whether continuing an existing session may send images: its own binding and transport win. */
export function continuationImageLimited(input: {
  config?: unknown;
  supportImage?: boolean | null;
}): boolean {
  return boundModelImage(input.config) === false || input.supportImage === false;
}

/** A model descriptor for continuous attachment checks, using the session's bound capability. */
export function continuationModel(
  config: unknown,
  model: { id?: string | null; name?: string | null } | undefined,
): { id?: string; name?: string; image?: boolean } | undefined {
  const image = boundModelImage(config);
  const id = model?.id ?? undefined;
  const name = model?.name ?? undefined;
  if (!id && !name && image === undefined) return undefined;
  return {
    ...(id ? { id } : {}),
    ...(name ? { name } : {}),
    ...(image !== undefined ? { image } : {}),
  };
}

/**
 * The effort to send when explicitly switching to another model. `undefined` leaves the saved
 * effort untouched; `""` clears it only when the model's restriction is known and excludes it.
 * An unknown capability report never erases the current effort.
 */
export function effortAfterModelPick(
  currentEffort: string | undefined,
  model: Pick<CatalogModel, "effortKnown" | "effortLevels"> | undefined,
): string | undefined {
  if (!currentEffort || !model || !model.effortKnown) return undefined;
  return model.effortLevels.includes(currentEffort) ? undefined : "";
}

/**
 * The effort for an explicit switch, reading the selected real ID's capability from the
 * current scope rather than a possibly stale candidate captured in an older generation.
 */
export function effortForModelPick(
  view: CatalogView | undefined,
  modelId: string,
  currentEffort: string | undefined,
): string | undefined {
  return effortAfterModelPick(currentEffort, findModel(view, modelId));
}

/**
 * The effort to send when resetting to the plugin's default model (`model: null`). Only an
 * explicit vendor effort list that excludes the current effort clears it; a missing list is
 * unknown and leaves the saved effort untouched. Explicit clearing is a separate action.
 */
export function effortAfterDefaultPick(
  currentEffort: string | undefined,
  vendorEfforts: readonly string[] | undefined,
): string | undefined {
  if (!currentEffort || vendorEfforts === undefined) return undefined;
  return vendorEfforts.includes(currentEffort) ? undefined : "";
}

/**
 * The blocking reason for a regular message in an existing conversation. The conversation
 * keeps its bound model and effort across catalog refreshes, so a removed model, unsupported
 * effort or in-flight catalog read never blocks continuing, queueing or steering. Only an
 * explicit model image restriction on the attachments actually sent blocks the message.
 */
export function continuationSendBlock(input: {
  attachmentProblem?: string;
}): string | undefined {
  return input.attachmentProblem;
}

/**
 * The fields that decide which model binding an agent uses right now. A temporary switched
 * snapshot is only valid while the authoritative agent still has the pre-switch binding.
 */
export function modelBindingStamp(agent: { model?: string | null; config?: unknown }): string {
  return JSON.stringify([
    agent.model ?? null,
    effortOf(agent.config) ?? null,
    accountOf({ config: agent.config }) ?? null,
    boundModelImage(agent.config) ?? null,
  ]);
}

export type SwitchedAgentSnapshot<T extends { id: string; model?: string | null; config?: unknown }> = {
  agentId: string;
  fromStamp: string;
  agent: T;
};

/**
 * The temporary Agent returned by an explicit model switch, while the parent's authoritative
 * Agent has not updated yet. Any authoritative update — including a later menu effort change —
 * ends the override so it can never hide the new effort.
 */
export function switchedAgentOverride<T extends { id: string; model?: string | null; config?: unknown }>(
  agent: T,
  switched: SwitchedAgentSnapshot<T> | undefined,
): T | undefined {
  if (!switched || switched.agentId !== agent.id) return undefined;
  if (modelBindingStamp(agent) !== switched.fromStamp) return undefined;
  if (modelBindingStamp(switched.agent) === switched.fromStamp) return undefined;
  return switched.agent;
}

/** A stable description of one scope generation, useful in tests and stale-response guards. */
export function catalogStamp(view: CatalogView | undefined): string {
  if (!view) return "";
  return JSON.stringify([
    view.node,
    view.plugin,
    view.account ?? "",
    view.pluginRevision ?? "",
    view.accountRevision ?? "",
    view.loginMissing,
    view.stale,
    view.known,
    view.models.map((model) => [model.id, model.name, model.efforts ?? null, model.image ?? null, model.aliases]),
  ]);
}

/**
 * The connection/node/plugin/login/catalog generation a chat or `/model` candidate was
 * produced in. Confirming a candidate compares this stamp with the current scope, so a
 * candidate found on node A can never create or switch a session on node B or against a
 * newer catalog generation.
 */
export type ModelCandidateScope = {
  connection: string;
  node: string;
  plugin: string;
  account?: string;
  catalog: string;
};

export function modelCandidateScope(view: CatalogView | undefined): ModelCandidateScope | undefined {
  if (!view) return undefined;
  return {
    connection: currentConnectionScope(),
    node: view.node,
    plugin: view.plugin,
    ...(view.account ? { account: view.account } : {}),
    catalog: catalogStamp(view),
  };
}

export type ModelCandidate = {
  plugin: string;
  account?: string;
  model: string;
  scope?: ModelCandidateScope;
};

/**
 * Re-validates a candidate against the latest view for its own plugin/login before any
 * create/switch/save happens. A changed connection, node, login or catalog generation is
 * rejected with a reselect reason; the real ID must still be offered by the current scope.
 */
export function validateModelCandidate(
  candidate: ModelCandidate,
  currentView: CatalogView | undefined,
): SelectionProblem | undefined {
  if (!currentView) {
    return {
      code: "missing-plugin",
      reason: "模型候选所属的厂商目录已不可用，请重新搜索并选择模型。",
      model: candidate.model,
    };
  }
  const currentScope = modelCandidateScope(currentView);
  const scope = candidate.scope;
  if (!scope || !currentScope) {
    return {
      code: "stale-catalog",
      reason: "模型候选来源已变化，请重新搜索并选择模型。",
      model: candidate.model,
    };
  }
  if (scope.connection !== currentScope.connection) {
    return {
      code: "stale-catalog",
      reason: "Hub 连接已切换，模型候选已失效，请重新搜索并选择模型。",
      model: candidate.model,
    };
  }
  if (scope.node !== currentScope.node) {
    return {
      code: "stale-catalog",
      reason: "执行节点已切换，模型候选已失效，请重新搜索并选择模型。",
      model: candidate.model,
    };
  }
  if (scope.plugin !== currentScope.plugin || (scope.account ?? "") !== (currentScope.account ?? "")) {
    return {
      code: "stale-catalog",
      reason: "模型候选的厂商或登录范围已变化，请重新选择账号和模型。",
      model: candidate.model,
    };
  }
  if (scope.catalog !== currentScope.catalog) {
    return {
      code: "stale-catalog",
      reason: "模型目录已更新，候选可能已移除或能力已变化，请重新搜索并选择模型。",
      model: candidate.model,
    };
  }
  return validateSelection(currentView, candidate.model, undefined);
}
