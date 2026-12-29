import { useState } from "react";
import type { ExtensionInfo } from "@bindings/ExtensionInfo";
import { api, errorText } from "../../api";
import manifest from "../../../../../extensions/work-board/extension.toml?raw";
import entry from "../../../../../extensions/work-board/gui/index.js?raw";

type Package = { name: string; files: Record<string, string> };
const board = { name: "work-board", files: { "extension.toml": manifest, "gui/index.js": entry } };

export function PackageInstaller({ rows, reload }: { rows: ExtensionInfo[]; reload: () => void }) {
  const [pkg, select] = useState<Package>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const existing = rows.find((r) => r.name === pkg?.name);
  const pending = existing?.pending?.version.fingerprint;
  const replacePrevious = !!pending && pending === existing?.previous_fingerprint;
  async function load(file: File) {
    setError("");
    select(undefined);
    try {
      if (file.size > 1500000) throw Error("请使用 1 MiB 以内的文本插件包。");
      const data = JSON.parse(await file.text());
      if (
        typeof data?.name !== "string" ||
        !/^[a-z][a-z0-9-]*$/.test(data.name) ||
        !data.files?.["extension.toml"] ||
        Object.values(data.files).some((s) => typeof s !== "string")
      )
        throw Error("插件包需要 name 和包含 extension.toml 的 files。");
      select(data);
    } catch (err) {
      setError(errorText(err));
    }
  }
  async function install(item: Package) {
    setBusy(true);
    setError("");
    try {
      await api.importExtension(item.name, item.files, replacePrevious ? pending : existing?.current?.fingerprint);
      reload();
      location.hash = "#/extensions/" + encodeURIComponent(item.name);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="settings-section">
      <div className="settings-head">
        <h2>安装与更新</h2>
        <span className="spacer" />
        <label className="chip small" style={{ cursor: "pointer" }}>
          选择本地插件包
          <input
            type="file"
            hidden
            accept=".json"
            disabled={busy}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void load(file);
            }}
          />
        </label>
      </div>
      <p className="muted small">
        仅导入可信来源的 JSON 包。插件可以运行本机程序，界面脚本可使用你的桌面权限。请核对文件差异后再批准。
      </p>
      {!rows.some((r) => r.name === board.name) && !pkg && (
        <div className="settings-head">
          <strong>Work 看板</strong>
          <span className="chip small">1.0.0</span>
          <span className="muted small">按状态汇总跨项目任务</span>
          <span className="spacer" />
          <button
            className="ghost small"
            onClick={() => {
              setError("");
              select(board);
            }}
          >
            查看内置插件
          </button>
        </div>
      )}
      {pkg && (
        <div className="ext-card">
          <strong>
            {pkg.name} · {Object.keys(pkg.files).length} 个文件
          </strong>
          <pre style={{ maxHeight: 180, overflow: "auto", whiteSpace: "pre-wrap" }}>{pkg.files["extension.toml"]}</pre>
          {replacePrevious && <p>将替换回退后保留的源文件，当前已批准的插件继续运行。</p>}
          {existing?.auto_trust || (existing?.pending && !replacePrevious) ? (
            <p>请先在详情页关闭自动信任并处理待批准的版本。</p>
          ) : (
            <button className="primary small" disabled={busy} onClick={() => void install(pkg)}>
              {busy ? "正在校验…" : existing ? "导入更新并审核" : "安装并审核"}
            </button>
          )}
          <button className="ghost small" disabled={busy} onClick={() => select(undefined)}>
            取消
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </section>
  );
}
