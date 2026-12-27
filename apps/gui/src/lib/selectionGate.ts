// The one readiness rule for any *new* model selection (new chat, new Work/reviewer/worker,
// explicit model switch or `/model`). A write may only happen once the current connection and
// node have both the plugin catalog and the account/quota snapshot loaded without a read
// failure, the vendor-source status is confirmed (legacy hubs included), the involved vendor's
// background re-read is not pending/failed, and plugin/account generations agree.
//
// Existing conversations do not pass through this gate: continuing an already bound session
// keeps its binding and only pays attention to its own attachment restrictions.

import type { AccountQuota } from "@bindings/AccountQuota";
import type { PluginInfo } from "@bindings/PluginInfo";
import { sameNode } from "./accountCatalog.ts";
import { currentConnectionScope } from "./connectionScope.ts";
import {
  catalogRefreshBlockReason,
  currentCatalogConnection,
  vendorCatalogBlockReason,
  type CatalogRefreshState,
} from "./catalogSync.ts";

export const submissionScopeChanged = "Hub 连接或执行节点已切换，已停止本次提交。请确认目标并重新选择。";

/** The desktop resolves the active Hub on each request. An ID from an earlier response
 * is only usable on that same connection generation and execution node. */
export function captureSubmissionScope(node: string | null | undefined, currentNode: () => string | null | undefined) {
  const hub = currentConnectionScope();
  const generation = currentCatalogConnection();
  return () => hub === currentConnectionScope() && generation === currentCatalogConnection() && sameNode(node, currentNode());
}

export type SelectionGateSources = {
  /** Current node's plugin catalog, or undefined until its first snapshot for this connection. */
  plugins: readonly PluginInfo[] | undefined;
  pluginsError?: string;
  /** Current quota snapshot's accounts, or undefined until the first snapshot arrives. */
  accounts: readonly AccountQuota[] | undefined;
  quotaError?: string;
  refresh: CatalogRefreshState;
  /** Execution node (empty/undefined = centre hub machine). */
  node?: string | null;
};

function isLocalNode(node?: string | null): boolean {
  const value = node?.trim();
  return !value || value.toLowerCase() === "local";
}

function accountOnNode(account: AccountQuota, node?: string | null): boolean {
  const owner = account.node?.trim();
  const remote = !!owner && owner.toLowerCase() !== "local";
  if (isLocalNode(node)) return !remote;
  return remote && owner === node!.trim();
}

/**
 * Why a new selection cannot be written yet, or undefined when the catalog is confirmed for
 * this connection/node/vendor generation. Every caller that can POST a new agent/model uses
 * this same rule so a fast plugins response can never bypass a still-missing quota (or the
 * other way around).
 */
export function selectionGateProblem(
  sources: SelectionGateSources,
  plugin?: string,
): string | undefined {
  const refreshReason = catalogRefreshBlockReason(sources.refresh);
  if (refreshReason) return refreshReason;
  if (!sources.plugins) {
    return sources.pluginsError
      ? `模型目录读取失败：${sources.pluginsError}，请重试刷新模型目录。`
      : "正在等待模型目录加载，请稍候…";
  }
  if (sources.pluginsError) {
    return `模型目录刷新失败：${sources.pluginsError}，请重试刷新模型目录。`;
  }
  if (!sources.accounts) {
    return sources.quotaError
      ? `账号模型目录读取失败：${sources.quotaError}，请重试刷新模型目录。`
      : "正在等待账号模型目录加载，请稍候…";
  }
  if (sources.quotaError) {
    return `账号模型目录刷新失败：${sources.quotaError}，请重试刷新模型目录。`;
  }
  if (!plugin) return undefined;
  const info = sources.plugins.find((p) => p.name === plugin);
  const revision = info?.model_revision;
  const vendor = vendorCatalogBlockReason(plugin, revision, sources.refresh);
  if (vendor) return vendor;
  if (revision) {
    const conflict = sources.accounts.some(
      (account) =>
        account.account.provider === plugin &&
        accountOnNode(account, sources.node) &&
        !!account.model_revision &&
        account.model_revision !== revision,
    );
    if (conflict) {
      return "模型目录与账号模型数据的版本不一致，正在重新读取，请稍后重试或重新选择。";
    }
  }
  return undefined;
}

/** True when any blocking reason comes from a failed/unloaded read (a retry can fix it). */
export function selectionGateHasReadProblem(reason: string | undefined): boolean {
  return !!reason && /读取失败|刷新失败|版本不一致/.test(reason);
}
