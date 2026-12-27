import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { RefreshCw } from "lucide-react";
import type { VendorSourcesResponse } from "@bindings/VendorSourcesResponse";
import type { VendorSwitchOutcome } from "@bindings/VendorSwitchOutcome";
import type { VendorSwitchStatus } from "@bindings/VendorSwitchStatus";
import { ApiError, api, errorText } from "../api";
import { ErrorBox } from "../components";
import { useHubData, usePlugins, waitForSourceRefresh } from "../hub";
import { useFeatureSupport } from "../lib/features";
import { vendorLabel } from "../lib/models";
import {
  beginCatalogSourceAction,
  catalogRefreshBlockReason,
  endCatalogSourceAction,
  finishCatalogRefresh,
  requestCatalogRefresh,
  runCatalogRefresh,
  subscribeCatalogSourceFinished,
  useCatalogRefresh,
} from "../lib/catalogSync";
import {
  codexVendorActions,
  modelOverlaySummary,
  modelOverlaySurface,
  pluginApprovalFingerprint,
  vendorActionError,
  vendorOutcomeLabel,
  vendorReleaseLabel,
  vendorRows,
} from "../lib/vendorSources";

function shortFp(fp?: string | null): string {
  if (!fp) return "—";
  return fp.length > 14 ? `${fp.slice(0, 12)}…` : fp;
}

function formatSyncTime(iso?: string | null): string {
  if (!iso) return "尚未同步";
  try {
    return `${new Date(iso).toLocaleString("zh-CN", { hour12: false })} 同步`;
  } catch {
    return iso;
  }
}

function CodexEffortsRow({
  status, operation, busyKey, disabled, changeVendor,
}: {
  status: VendorSwitchStatus;
  operation?: VendorSwitchOutcome;
  busyKey?: string;
  disabled: boolean;
  changeVendor: (key: string, action: () => Promise<VendorSourcesResponse>) => Promise<void>;
}) {
  const { install, rollback, uninstall } = codexVendorActions(status);
  return (
    <div className="setting-line">
      <div className="model-name">
        <div className="setting-label">Codex 推理档位</div>
        <div className="setting-hint">当前生效：{vendorReleaseLabel(status.current)}</div>
        <div className="setting-hint">
          候选版本：{status.candidate_version ? `v${status.candidate_version}` : "暂无"}
        </div>
        {status.blocked_reason && <div className="setting-hint">无法应用：{status.blocked_reason}</div>}
        {status.rollback_target && (
          <div className="setting-hint">回退目标：{vendorReleaseLabel(status.rollback_target)}</div>
        )}
        {status.rollback_blocked_reason && (
          <div className="setting-hint">无法回退：{status.rollback_blocked_reason}</div>
        )}
        {operation && operation.revision === status.revision && (
          <div className="setting-hint" role="status">{vendorOutcomeLabel(operation)}</div>
        )}
      </div>
      <div className="row">
        <button
          className="primary small"
          disabled={disabled || !install}
          onClick={() => install && void changeVendor("install-codex", () => api.installVendor(install))}
        >
          {busyKey === "install-codex" ? "应用中…" : status.current.kind === "official" ? "更新" : "安装"}
        </button>
        {status.rollback_target && (
          <button
            className="ghost small"
            disabled={disabled || !rollback}
            onClick={() => rollback && void changeVendor("rollback-codex", () => api.rollbackVendor(rollback))}
          >
            {busyKey === "rollback-codex" ? "回退中…" : "一键回退"}
          </button>
        )}
        {status.current.kind === "official" && (
          <button
            className="ghost small"
            disabled={disabled || !uninstall}
            onClick={() => uninstall && void changeVendor("uninstall-codex", () => api.uninstallVendor(uninstall))}
          >
            {busyKey === "uninstall-codex" ? "移除中…" : "移除热修补"}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * External vendor sources (official signed hot-patches & third-party catalogs) plus snapshot
 * approval controls for local/third-party executable plugin adapters (`account_adapter` /
 * `driver-rpc`).
 */
export function VendorSourcesSection() {
  const plugins = usePlugins();
  const sources = useHubData(
    () =>
      api.vendorSources().catch((err) => {
        // Older hubs without `/v1/vendor-sources` simply hide the catalog card.
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }),
    [],
    (e) => e.type === "plugin.changed" || e.type.startsWith("account."),
  );
  const feature = useFeatureSupport("vendor_models_v1");
  const catalogRefresh = useCatalogRefresh();
  const [busyKey, setBusyKey] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [operation, setOperation] = useState<VendorSwitchOutcome>();
  // A source write finished while this mount was showing an older snapshot: keep candidate
  // writes disabled until the new /vendor-sources read actually arrives (or its retry succeeds).
  const [snapshotStale, setSnapshotStale] = useState(false);
  const ownAction = useRef(false);
  const [addingSource, setAddingSource] = useState(false);
  const [srcId, setSrcId] = useState("");
  const [srcName, setSrcName] = useState("");
  const [srcUrl, setSrcUrl] = useState("");
  const [srcPubkey, setSrcPubkey] = useState("");

  const reloadSources = useCallback(async () => {
    const result = await sources.reload();
    if (result.ok) setSnapshotStale(false);
    return result;
  }, [sources.reload]);

  // A page mounted while another (or a previous) mount's source write was in flight re-reads
  // its candidates as soon as that shared write finishes, even without any SSE event. The old
  // candidate snapshot stays disabled until that read confirms the new one; a read failure
  // keeps the retry path visible.
  useEffect(() => subscribeCatalogSourceFinished(() => {
    if (ownAction.current) return;
    setSnapshotStale(true);
    void (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const result = await reloadSources();
        if (!result.aborted) break;
      }
    })();
  }), [reloadSources]);
  useEffect(() => {
    if (sources.loading) setSnapshotStale(false);
  }, [sources.loading]);

  async function runAction(key: string, action: () => Promise<unknown>, refreshCatalog = true) {
    // The mutex and readiness probe live in the shared coordinator, so a second mount of
    // settings cannot supersede an install/rollback that is still waiting on its POST.
    const token = beginCatalogSourceAction(key, waitForSourceRefresh);
    if (token === undefined) return;
    ownAction.current = true;
    setBusyKey(key);
    setActionError(undefined);
    try {
      const result = await action();
      if (result && typeof result === "object" && "operation" in result) {
        const outcome = (result as VendorSourcesResponse).operation;
        if (outcome) setOperation(outcome);
      }
    } catch (err) {
      const status = err instanceof ApiError ? err.status : undefined;
      setActionError(vendorActionError(errorText(err), status));
    } finally {
      // Keep the controls locked until the actual picker readers (quota, plugins, node plugins)
      // have re-read the new generation. This run is owned by catalogSync, so unmounting this
      // settings page or replaying effects in StrictMode cannot skip or cancel it; a generic
      // refresh requested meanwhile merges into this action rather than replacing its epoch.
      try {
        if (refreshCatalog) {
          await runCatalogRefresh(token, { ready: waitForSourceRefresh });
        } else {
          finishCatalogRefresh(token);
        }
      } finally {
        try {
          await reloadSources();
        } catch {
          // The page shows its own load error; pickers are already unlocked/failed above.
        }
        endCatalogSourceAction(token);
        ownAction.current = false;
        // The page's own busy state always ends with its own action, even if it was unmounted.
        setBusyKey(undefined);
      }
    }
  }

  function changeVendor(key: string, action: () => Promise<VendorSourcesResponse>) {
    return runAction(key, action, true);
  }

  function submitSource(event: FormEvent) {
    event.preventDefault();
    return runAction("save-source", async () => {
      await api.saveVendorSource({
        id: srcId.trim(),
        name: srcName.trim(),
        url: srcUrl.trim(),
        mirrors: [],
        public_key: srcPubkey.trim() || undefined,
        enabled: true,
      });
      setSrcId("");
      setSrcName("");
      setSrcUrl("");
      setSrcPubkey("");
      setAddingSource(false);
    });
  }

  const gatedPlugins = (plugins.data ?? []).filter((p) => p.trust);
  const catalog = sources.data;
  const rows = catalog ? vendorRows(catalog) : [];
  // A source write begun by an earlier mount keeps its key in the shared coordinator; the
  // re-opened settings page must still show it busy and refuse a second write.
  const activeKey = busyKey ?? catalogRefresh.sourceKey;
  const busy = Boolean(activeKey);
  const snapshotPending = snapshotStale && !busy;
  const syncing = activeKey === "sync";
  const vendorActionsDisabled = busy || snapshotPending || Boolean(sources.error);
  // Model-package operations need both the Hub's explicit end-to-end feature and the state
  // fields; ordinary vendor actions and Codex efforts remain independent of this gate.
  const visibleModelOverlays = modelOverlaySurface(catalog, feature) ?? [];
  const showModelOverlays = modelOverlaySurface(catalog, feature) !== undefined;
  const refreshFailure = catalogRefreshBlockReason(catalogRefresh);
  const vendorStatusUnconfirmed = !catalogRefresh.vendorStatus.confirmed;
  const vendorStatusError = vendorStatusUnconfirmed ? catalogRefresh.vendorStatus.error : undefined;

  return (
    <>
      {(catalog || sources.error) && (
        <section className="settings-section">
          <div className="settings-head">
            <h2>厂商源与热修补</h2>
            {catalog && <span className="chip">{catalog.sources.length} 个源</span>}
            <div className="spacer" />
            <button
              className="ghost small"
              onClick={() => setAddingSource((v) => !v)}
              disabled={vendorActionsDisabled || !catalog}
            >
              {addingSource ? "取消添加" : "添加自定义源"}
            </button>
            <button
              className="ghost"
              onClick={() => void runAction("sync", () => api.syncVendorSources())}
              disabled={vendorActionsDisabled || !catalog}
              title="从已启用的厂商源拉取最新 index.json 并校验签名"
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <RefreshCw
                  size={13}
                  aria-hidden
                  style={syncing ? { animation: "spin 1s linear infinite" } : undefined}
                />
                {syncing ? "同步中…" : "同步厂商源"}
              </span>
            </button>
          </div>
          <p className="setting-hint">
            从独立厂商源在线安装新厂商适配，或对内置厂商做热修补（如网关域名、模型列表、探测路径），无需升级主程序。官方源默认校验 Minisign 签名。
          </p>
          <ErrorBox error={actionError} />
          {catalogRefresh.phase === "failed" || vendorStatusError ? (
            <div className="row">
              <ErrorBox error={refreshFailure} />
              <button
                className="ghost small"
                type="button"
                disabled={busy}
                onClick={() => void requestCatalogRefresh({ ready: waitForSourceRefresh })}
              >
                重试刷新模型目录
              </button>
            </div>
          ) : vendorStatusUnconfirmed ? (
            <div className="setting-hint" role="status">
              正在确认厂商模型状态，确认新候选前暂不可创建或换模。
            </div>
          ) : null}
          <ErrorBox error={sources.error && `无法刷新厂商状态。${sources.error}`} />
          {sources.error && (
            <button className="ghost small" disabled={busy} onClick={() => void reloadSources()}>
              刷新厂商状态
            </button>
          )}
          {snapshotPending && (
            <div className="setting-hint" role="status">
              正在读取最新厂商状态，确认新候选前暂不可执行安装或更新。
            </div>
          )}

          {addingSource && (
            <form className="setting-card" onSubmit={(e) => void submitSource(e)}>
              <div className="setting-line">
                <label className="setting-label" htmlFor="vs-id">源 ID（slug）</label>
                <input
                  id="vs-id"
                  value={srcId}
                  onChange={(e) => setSrcId(e.target.value)}
                  placeholder="my-team"
                  required
                />
              </div>
              <div className="setting-line">
                <label className="setting-label" htmlFor="vs-name">显示名称</label>
                <input
                  id="vs-name"
                  value={srcName}
                  onChange={(e) => setSrcName(e.target.value)}
                  placeholder="团队自定义厂商源"
                  required
                />
              </div>
              <div className="setting-line">
                <label className="setting-label" htmlFor="vs-url">index.json 地址</label>
                <input
                  id="vs-url"
                  value={srcUrl}
                  onChange={(e) => setSrcUrl(e.target.value)}
                  placeholder="https://raw.githubusercontent.com/.../index.json"
                  required
                />
              </div>
              <div className="setting-line">
                <label className="setting-label" htmlFor="vs-pk">Minisign 公钥（可选）</label>
                <input
                  id="vs-pk"
                  value={srcPubkey}
                  onChange={(e) => setSrcPubkey(e.target.value)}
                  placeholder="留空则按未签名第三方源处理，安装可执行插件需人工审批"
                />
              </div>
              <div className="setting-line">
                <span className="setting-hint">仅支持 https:// 地址（本机调试允许 http://127.0.0.1）。</span>
                <button className="primary small" type="submit" disabled={vendorActionsDisabled}>
                  {activeKey === "save-source" ? "保存中…" : "保存源"}
                </button>
              </div>
            </form>
          )}

          <div className="setting-card">
            {catalog?.sources.map((src) => (
              <div className="setting-line" key={src.id}>
                <div className="model-name">
                  <div className="setting-label">
                    {src.name}
                    {src.official && <span className="chip small">官方</span>}
                    {!src.enabled && <span className="chip small">已禁用</span>}
                    {src.signature_verified && <span className="chip small">已验签</span>}
                    {!src.has_public_key && <span className="chip small">未签名</span>}
                  </div>
                  <div className="setting-hint mono">{src.url}</div>
                  <div className="setting-hint">
                    {formatSyncTime(src.last_synced_at)}
                    {src.last_error && ` · 上次失败：${src.last_error}`}
                  </div>
                </div>
                <div className="row">
                  <button
                    className="ghost small"
                    disabled={vendorActionsDisabled || !src.enabled}
                    onClick={() => void runAction("sync", () => api.syncVendorSources(src.id))}
                  >
                    同步
                  </button>
                  {!src.official && (
                    <button
                      className="ghost small"
                      disabled={vendorActionsDisabled}
                      onClick={() => void runAction(`rm-source:${src.id}`, () => api.removeVendorSource(src.id))}
                    >
                      删除
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          {(catalog?.codex_efforts || rows.length > 0) && (
            <div className="setting-card">
              {catalog?.codex_efforts && (
                <CodexEffortsRow
                  status={catalog.codex_efforts}
                  operation={operation}
                  busyKey={activeKey}
                  disabled={vendorActionsDisabled}
                  changeVendor={changeVendor}
                />
              )}
              {rows.map((row) => {
                const { entry, installedVersion, uninstall } = row;
                const installKey = `install:${row.key}`;
                const uninstallKey = `uninstall:${row.key}`;
                const canUpdate = Boolean(installedVersion && entry?.update_available);
                return (
                  <div className="setting-line" key={row.key}>
                    <div className="model-name">
                      <div className="setting-label">
                        {entry?.display_name ?? row.name}
                        {entry && (
                          <span className="chip small">
                            {entry.kind === "overlay" ? "内置热修" : "外部厂商"}
                          </span>
                        )}
                        {installedVersion && (
                          <span className="chip small">已安装 v{installedVersion}</span>
                        )}
                        {installedVersion && entry?.trust?.status === "pending" && (
                          <span className="chip small danger">待审批</span>
                        )}
                      </div>
                      {entry?.description && <div className="setting-hint">{entry.description}</div>}
                      <div className="setting-hint mono">
                        {row.name} · 来源 {row.sourceId}
                        {entry ? ` · 候选 v${entry.version}` : ""}
                        {entry?.min_hub_version ? ` · 需 Hub ≥ ${entry.min_hub_version}` : ""}
                      </div>
                      {row.installBlockedReason && row.installBlockedReason !== row.uninstallBlockedReason && (
                        <div className="setting-hint">无法应用：{row.installBlockedReason}</div>
                      )}
                      {row.uninstallBlockedReason && (
                        <div className="setting-hint">
                          {row.uninstallBlockedReason === row.installBlockedReason ? "无法应用或卸载：" : "无法卸载："}
                          {row.uninstallBlockedReason}
                        </div>
                      )}
                    </div>
                    <div className="row">
                      {entry && (!installedVersion || canUpdate) && (
                        <button
                          className={canUpdate ? "primary small" : "ghost small"}
                          disabled={vendorActionsDisabled || Boolean(row.installBlockedReason)}
                          onClick={() => void changeVendor(installKey, () =>
                            api.installVendor({ source_id: entry.source_id, name: entry.name }),
                          )}
                        >
                          {activeKey === installKey
                            ? "应用中…"
                            : canUpdate
                              ? "更新"
                              : entry.kind === "overlay"
                                ? "应用热修"
                                : "安装"}
                        </button>
                      )}
                      {installedVersion && (
                        <button
                          className="ghost small"
                          disabled={vendorActionsDisabled || !uninstall}
                          onClick={() => uninstall && void changeVendor(uninstallKey, () => api.uninstallVendor(uninstall))}
                        >
                          {activeKey === uninstallKey
                            ? "移除中…"
                            : entry?.is_builtin
                              ? "移除热修"
                              : "卸载"}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {catalog && catalog.entries.length === 0 && (
            <p className="setting-hint">
              还没有同步到目录条目，点击右上角「同步厂商源」拉取可用厂商与热修补。
            </p>
          )}

          {showModelOverlays && (
            <div className="setting-card">
              <div className="setting-line">
                <div className="model-name">
                  <div className="setting-label">模型包</div>
                  <div className="setting-hint">
                    官方签名索引中的模型数据按厂商独立更新与回退。同步只刷新候选，安装或回退不会自动进行。
                  </div>
                </div>
              </div>
              {visibleModelOverlays.map((overlay) => {
                const summary = modelOverlaySummary(overlay);
                const plugin = plugins.data?.find((p) => p.name === overlay.name);
                const installKey = `models-install:${overlay.name}`;
                const rollbackKey = `models-rollback:${overlay.name}`;
                return (
                  <div className="setting-line" key={`model:${overlay.source_id}:${overlay.name}`}>
                    <div className="model-name">
                      <div className="setting-label">
                        {vendorLabel(overlay.name, plugin)}
                        <span className="chip small">模型包</span>
                        <span className="chip small mono">{overlay.name}</span>
                      </div>
                      <div className="setting-hint">
                        版本：{summary.current}{summary.candidate ? ` · 候选 ${summary.candidate}` : " · 暂无候选"}
                      </div>
                      <div className="setting-hint">来源：{summary.sourceId}</div>
                      <div className="setting-hint">回退目标：{summary.rollbackTarget}</div>
                      <div className="setting-hint">{summary.changes}</div>
                      {summary.blockedReason && <div className="setting-hint">无法应用：{summary.blockedReason}</div>}
                      {summary.rollbackBlockedReason && (
                        <div className="setting-hint">无法回退：{summary.rollbackBlockedReason}</div>
                      )}
                      {summary.notice && <div className="setting-hint">提示：{summary.notice}</div>}
                      <div className={`setting-hint${summary.refreshFailed ? " danger" : ""}`} role="status">
                        {summary.refresh}
                      </div>
                      {operation && operation.revision === overlay.status.revision && (
                        <div className="setting-hint" role="status">{vendorOutcomeLabel(operation)}</div>
                      )}
                    </div>
                    <div className="row">
                      <button
                        className="primary small"
                        disabled={vendorActionsDisabled || !summary.actions.install}
                        onClick={() => {
                          const install = summary.actions.install;
                          if (install) void changeVendor(installKey, () => api.installVendor(install));
                        }}
                      >
                        {activeKey === installKey
                          ? "应用中…"
                          : overlay.status.current.kind === "official" ? "更新" : "安装"}
                      </button>
                      {overlay.status.rollback_target && (
                        <button
                          className="ghost small"
                          disabled={vendorActionsDisabled || !summary.actions.rollback}
                          onClick={() => {
                            const rollback = summary.actions.rollback;
                            if (rollback) void changeVendor(rollbackKey, () => api.rollbackVendor(rollback));
                          }}
                        >
                          {activeKey === rollbackKey ? "回退中…" : "回退"}
                        </button>
                      )}
                      {summary.refreshFailed && (
                        <button
                          className="ghost small"
                          type="button"
                          disabled={busy}
                          title="重新同步官方源，让 Hub 再执行一次账号模型重读"
                          onClick={() => void runAction(
                            `models-sync:${overlay.name}`,
                            () => api.syncVendorSources(overlay.source_id),
                            true,
                          )}
                        >
                          {activeKey === `models-sync:${overlay.name}` ? "同步中…" : "重新同步"}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
              {visibleModelOverlays.length === 0 && (
                <p className="setting-hint">
                  当前索引没有模型包候选。同步官方源后可在这里查看版本、变化摘要、阻塞原因和回退目标。
                </p>
              )}
            </div>
          )}
        </section>
      )}

      {gatedPlugins.length > 0 && (
        <section className="settings-section">
          <div className="settings-head">
            <h2>外部插件审批</h2>
            <span className="chip">{gatedPlugins.length} 个可执行插件</span>
          </div>
          <p className="setting-hint">
            本地或第三方源中的可执行适配器（`account_adapter` / `driver-rpc`）或覆盖内置命令的插件，默认以只读快照隔离，需管理员核对指纹后批准才会运行。
          </p>
          {!catalog && !sources.error && <ErrorBox error={actionError} />}
          <div className="setting-card">
            {gatedPlugins.map((p) => {
              const trust = p.trust!;
              const pending = trust.status === "pending";
              const fp = trust.pending_fingerprint ?? trust.fingerprint;
              const approvalFingerprint = pluginApprovalFingerprint(trust);
              return (
                <div className="setting-line" key={p.name}>
                  <div className="model-name">
                    <div className="setting-label">
                      {vendorLabel(p.name, p)}
                      <span
                        className={`chip small ${
                          trust.status === "error" || pending ? "danger" : ""
                        }`}
                      >
                        {trust.status === "approved"
                          ? "已批准"
                          : trust.status === "pending"
                            ? "待审批"
                            : "异常"}
                      </span>
                      {trust.overrides_builtin && <span className="chip small danger">覆盖内置</span>}
                    </div>
                    <div className="setting-hint mono">
                      {p.name} · SHA-256 {shortFp(fp)}
                      {trust.pending_fingerprint && trust.fingerprint
                        ? `（当前运行 ${shortFp(trust.fingerprint)}）`
                        : ""}
                    </div>
                    {trust.error && <div className="setting-hint">{trust.error}</div>}
                  </div>
                  <div className="row">
                    {approvalFingerprint && (
                      <button
                        className="primary small"
                        disabled={busy}
                        onClick={() => void runAction(`approve:${p.name}`, () =>
                          api.approvePlugin(p.name, approvalFingerprint), true,
                        )}
                      >
                        {activeKey === `approve:${p.name}` ? "批准中…" : "批准启用"}
                      </button>
                    )}
                    {trust.fingerprint && (
                      <button
                        className="ghost small"
                        disabled={busy}
                        onClick={() => void runAction(`revoke:${p.name}`, () => api.revokePlugin(p.name), true)}
                      >
                        {activeKey === `revoke:${p.name}` ? "撤销中…" : "撤销"}
                      </button>
                    )}
                    <button
                      role="switch"
                      aria-checked={trust.auto_trust}
                      aria-label={`自动信任 ${p.name}`}
                      className={`toggle ${trust.auto_trust ? "on" : ""}`}
                      disabled={busy}
                      title="自动信任后续本地改动（开发自建插件时可用）"
                      onClick={() => void runAction(`autotrust:${p.name}`, () =>
                        api.setPluginAutoTrust(p.name, !trust.auto_trust), true,
                      )}
                    >
                      <span />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </>
  );
}
