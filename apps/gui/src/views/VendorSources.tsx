import { useRef, useState, type FormEvent } from "react";
import { RefreshCw } from "lucide-react";
import type { VendorSourcesResponse } from "@bindings/VendorSourcesResponse";
import type { VendorSwitchOutcome } from "@bindings/VendorSwitchOutcome";
import type { VendorSwitchStatus } from "@bindings/VendorSwitchStatus";
import { ApiError, api, errorText } from "../api";
import { ErrorBox } from "../components";
import { useHubData, usePlugins } from "../hub";
import { vendorLabel } from "../lib/models";
import {
  codexVendorActions,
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
    (e) => e.type === "plugin.changed",
  );
  const inFlight = useRef(false);
  const [busyKey, setBusyKey] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [operation, setOperation] = useState<VendorSwitchOutcome>();
  const [addingSource, setAddingSource] = useState(false);
  const [srcId, setSrcId] = useState("");
  const [srcName, setSrcName] = useState("");
  const [srcUrl, setSrcUrl] = useState("");
  const [srcPubkey, setSrcPubkey] = useState("");

  async function runAction(key: string, action: () => Promise<unknown>, refreshPlugins = false) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusyKey(key);
    setActionError(undefined);
    try {
      await action();
    } catch (err) {
      setActionError(vendorActionError(errorText(err), err instanceof ApiError ? err.status : undefined));
    } finally {
      if (refreshPlugins) plugins.reload();
      // Keep the controls locked until we have re-read the Hub, including after a rejected write.
      await sources.reload();
      inFlight.current = false;
      setBusyKey(undefined);
    }
  }

  function changeVendor(key: string, action: () => Promise<VendorSourcesResponse>) {
    return runAction(key, async () => {
      const result = await action();
      if (result.operation) setOperation(result.operation);
    }, true);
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
  const busy = Boolean(busyKey);
  const syncing = busyKey === "sync";
  const vendorActionsDisabled = busy || Boolean(sources.error);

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
              disabled={busy || !catalog}
            >
              {addingSource ? "取消添加" : "添加自定义源"}
            </button>
            <button
              className="ghost"
              onClick={() => void runAction("sync", () => api.syncVendorSources())}
              disabled={busy || !catalog}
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
          <ErrorBox error={sources.error && `无法刷新厂商状态。${sources.error}`} />
          {sources.error && (
            <button className="ghost small" disabled={busy} onClick={() => void sources.reload()}>
              刷新厂商状态
            </button>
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
                <button className="primary small" type="submit" disabled={busy}>
                  {busyKey === "save-source" ? "保存中…" : "保存源"}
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
                    disabled={busy || !src.enabled}
                    onClick={() => void runAction("sync", () => api.syncVendorSources(src.id))}
                  >
                    同步
                  </button>
                  {!src.official && (
                    <button
                      className="ghost small"
                      disabled={busy}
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
                  busyKey={busyKey}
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
                          {busyKey === installKey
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
                          {busyKey === uninstallKey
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
                        {busyKey === `approve:${p.name}` ? "批准中…" : "批准启用"}
                      </button>
                    )}
                    {trust.fingerprint && (
                      <button
                        className="ghost small"
                        disabled={busy}
                        onClick={() => void runAction(`revoke:${p.name}`, () => api.revokePlugin(p.name), true)}
                      >
                        {busyKey === `revoke:${p.name}` ? "撤销中…" : "撤销"}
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
