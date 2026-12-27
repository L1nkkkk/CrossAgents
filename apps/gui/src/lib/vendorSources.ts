import type { InstallVendorRequest } from "@bindings/InstallVendorRequest";
import type { ModelOverlayChanges } from "@bindings/ModelOverlayChanges";
import type { ModelOverlayStatus } from "@bindings/ModelOverlayStatus";
import type { ModelRefresh } from "@bindings/ModelRefresh";
import type { PluginInfo } from "@bindings/PluginInfo";
import type { RollbackVendorRequest } from "@bindings/RollbackVendorRequest";
import type { UninstallVendorRequest } from "@bindings/UninstallVendorRequest";
import type { VendorCatalogEntry } from "@bindings/VendorCatalogEntry";
import type { VendorInstallation } from "@bindings/VendorInstallation";
import type { VendorRelease } from "@bindings/VendorRelease";
import type { VendorSourcesResponse } from "@bindings/VendorSourcesResponse";
import type { VendorSwitchOutcome } from "@bindings/VendorSwitchOutcome";
import type { VendorSwitchStatus } from "@bindings/VendorSwitchStatus";

const officialCodex = { source_id: "official", name: "codex" };

export function codexVendorActions(status: VendorSwitchStatus) {
  const { candidate_version, install_token, revision, rollback_target } = status;
  return {
    install: candidate_version && install_token && !status.blocked_reason
      ? { ...officialCodex, install_token } satisfies InstallVendorRequest
      : undefined,
    rollback: rollback_target && revision && !status.rollback_blocked_reason
      ? { ...officialCodex, revision } satisfies RollbackVendorRequest
      : undefined,
    uninstall: status.current.kind === "official" && revision
      ? { name: officialCodex.name, revision } satisfies UninstallVendorRequest
      : undefined,
  };
}

export function vendorReleaseLabel(release: VendorRelease): string {
  switch (release.kind) {
    case "built_in": return "内置";
    case "official": return `v${release.version}`;
    case "local": return "本地配置";
  }
}

export function vendorOutcomeLabel(outcome: VendorSwitchOutcome): string {
  const action = outcome.action === "install"
    ? outcome.previous.kind === "official" ? "更新成功" : "安装成功"
    : outcome.action === "rollback" ? "回退成功" : "已移除热修补";
  return `${action}，${vendorReleaseLabel(outcome.previous)} → ${vendorReleaseLabel(outcome.current)}`;
}

type VendorRow = {
  key: string;
  name: string;
  sourceId: string;
  entry?: VendorCatalogEntry;
  installedVersion?: string;
  installBlockedReason?: string;
  uninstallBlockedReason?: string;
  uninstall?: UninstallVendorRequest;
};

const vendorKey = ({ source_id, name }: { source_id: string; name: string }) => `${source_id}:${name}`;

export function vendorRows(catalog: VendorSourcesResponse): VendorRow[] {
  const installed = new Map((catalog.installed ?? []).map((item) => [vendorKey(item), item]));
  const ownerByName = new Map((catalog.installed ?? []).map((item) => [item.name, item.source_id]));
  const rows = new Map<string, VendorRow>();

  function localRow(item: VendorInstallation): VendorRow {
    const uninstallBlockedReason = item.uninstall_blocked_reason
      ?? (item.uninstall_token ? undefined : "Hub 未提供此安装的卸载凭据。");
    return {
      key: vendorKey(item),
      name: item.name,
      sourceId: item.source_id,
      installedVersion: item.version,
      uninstallBlockedReason,
      uninstall: item.uninstall_token && !uninstallBlockedReason
        ? { name: item.name, uninstall_token: item.uninstall_token }
        : undefined,
    };
  }

  for (const entry of catalog.entries) {
    const key = vendorKey(entry);
    if (rows.has(key)) continue;
    const managed = key === vendorKey(officialCodex);
    if (managed && catalog.codex_efforts) continue;
    const own = installed.get(key);
    const owner = ownerByName.get(entry.name) ?? entry.installed_source_id;
    const installBlockedReason = entry.blocked_reason
      ?? (managed ? "Hub 未提供官方 Codex 的安装凭据。" : undefined)
      ?? (owner && owner !== entry.source_id ? `同名厂商已从来源 ${owner} 安装。` : undefined)
      ?? (!owner && entry.installed_version ? "Hub 未确认已安装版本的来源。" : undefined)
      ?? own?.uninstall_blocked_reason;
    const row: VendorRow = own ? localRow(own) : { key, name: entry.name, sourceId: entry.source_id };
    // Older Hubs can report a version in the catalog without reporting a verifiable directory.
    if (!catalog.installed && entry.installed_source_id === entry.source_id && entry.installed_version) {
      row.installedVersion = entry.installed_version;
      row.uninstallBlockedReason = "Hub 未提供此安装的卸载凭据。";
    }
    rows.set(key, { ...row, entry, installBlockedReason });
    installed.delete(key);
  }
  for (const item of installed.values()) rows.set(vendorKey(item), localRow(item));
  return [...rows.values()];
}

export function pluginApprovalFingerprint(trust: PluginInfo["trust"]): string | undefined {
  return trust?.status === "pending" ? trust.pending_fingerprint ?? trust.fingerprint : undefined;
}

export function vendorActionError(message: string, status?: number): string {
  return status === 409
    ? `操作冲突，版本或安装信息可能已过期。请核对刷新后的厂商状态再试。Hub 返回：${message}`
    : message;
}

/** Official signed model packages use the `models:<plugin>` selector, never a bare slug. */
export function modelOverlayName(plugin: string): string {
  return `models:${plugin}`;
}

export function modelOverlayActions(overlay: Pick<ModelOverlayStatus, "name" | "source_id" | "status">) {
  const { candidate_version, install_token, revision, rollback_target } = overlay.status;
  const name = modelOverlayName(overlay.name);
  return {
    install: candidate_version && install_token && !overlay.status.blocked_reason
      ? { source_id: overlay.source_id, name, install_token } satisfies InstallVendorRequest
      : undefined,
    rollback: rollback_target && revision && !overlay.status.rollback_blocked_reason
      ? { source_id: overlay.source_id, name, revision } satisfies RollbackVendorRequest
      : undefined,
  };
}

export function modelOverlays(catalog: VendorSourcesResponse): ModelOverlayStatus[] {
  return catalog.model_overlays_v1 ?? [];
}

/**
 * Model-package controls need both the Hub's explicit `vendor_models_v1` feature and the
 * response fields. State alone (for example from a newer Hub that has not announced the full
 * chain yet) must not expose operations.
 */
export function modelOverlaySurface(
  catalog: VendorSourcesResponse | null | undefined,
  feature: { show: boolean; disabled: boolean },
): ModelOverlayStatus[] | undefined {
  if (!catalog || catalog.model_overlays_v1 === undefined) return undefined;
  if (!feature.show || feature.disabled) return undefined;
  return catalog.model_overlays_v1;
}

export function modelOverlayPending(catalog: VendorSourcesResponse | undefined): boolean {
  return modelOverlays(catalog ?? { sources: [], entries: [] }).some((overlay) => overlay.refresh === "pending");
}

export function modelOverlayChangesLabel(changes: ModelOverlayChanges | undefined): string {
  if (!changes) return "差异：尚未校验新载荷，同步并安装后显示上次切换的实际差异。";
  const parts = [`${vendorReleaseLabel(changes.from)} → ${vendorReleaseLabel(changes.to)}`];
  if (changes.added.length) parts.push(`新增 ${changes.added.join("、")}`);
  if (changes.removed.length) parts.push(`移除 ${changes.removed.join("、")}`);
  if (changes.changed.length) parts.push(`变更 ${changes.changed.join("、")}`);
  if (parts.length === 1) parts.push("模型与字段无变化");
  return `差异：${parts.join("；")}（包数据差异，账号最终可用性另算）`;
}

export function modelOverlayRefreshLabel(refresh: ModelRefresh, error?: string): string {
  switch (refresh) {
    case "pending": return "正在重读账号模型…";
    case "ready": return "账号模型已重读";
    case "failed": return `账号模型重读失败${error ? `：${error}` : ""}`;
  }
}

/** What the model-package row shows, kept pure so old-Hub and blocked states are testable. */
export function modelOverlaySummary(overlay: ModelOverlayStatus) {
  const { status, refresh, refresh_error, changes, notice } = overlay;
  const actions = modelOverlayActions(overlay);
  return {
    name: overlay.name,
    sourceId: overlay.source_id,
    current: vendorReleaseLabel(status.current),
    candidate: status.candidate_version ? `v${status.candidate_version}` : undefined,
    rollbackTarget: status.rollback_target ? vendorReleaseLabel(status.rollback_target) : "暂无",
    blockedReason: status.blocked_reason,
    rollbackBlockedReason: status.rollback_blocked_reason,
    changes: modelOverlayChangesLabel(changes),
    refresh: modelOverlayRefreshLabel(refresh, refresh_error),
    refreshFailed: refresh === "failed",
    refreshPending: refresh === "pending",
    notice,
    actions,
  };
}

/** A 409 on a model/agent write keeps the saved choice and asks the person to reselect. */
export function selectionActionError(message: string, status?: number): string {
  if (status !== 409) return message;
  return message.includes("重新选择")
    ? message
    : `模型目录或账号状态已变化，请重新选择。Hub 返回：${message}`;
}
