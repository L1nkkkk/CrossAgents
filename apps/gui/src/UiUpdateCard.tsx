import { useEffect, useState } from "react";
import { errorText } from "./api";
import type { UiUpdateAction, UiUpdateState } from "./bridge";
import { ErrorBox } from "./components";
import { hasUnsentMessages } from "./outbox";

const label = (revision: number) => revision ? "界面 " + revision : "内置界面";

export function UiUpdateCard() {
  const update = window.crossagents?.uiUpdate;
  const [state, setState] = useState<UiUpdateState>();
  const [busy, setBusy] = useState<UiUpdateAction>();
  const [confirm, setConfirm] = useState<"apply" | "rollback">();
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!update) return;
    let disposed = false;
    let timer: number | undefined;
    function load() {
      update!("status").then((s) => {
        if (disposed) return;
        setState(s);
        if (s.pending) timer = window.setTimeout(load, 1000);
      }, (e) => { if (!disposed) setError(errorText(e)); });
    }
    load();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [update]);

  if (!update) return null;
  async function run(action: UiUpdateAction, revision?: number) {
    if (!update || busy) return;
    setError(undefined);
    if ((action === "apply" || action === "rollback") && hasUnsentMessages()) {
      setError("还有发送中或待重试的消息，请处理后再刷新，以免丢失消息和附件。");
      return;
    }
    setBusy(action);
    try {
      setState(await update(action, revision));
      setChecked(action === "check");
      setConfirm(undefined);
    } catch (e) {
      setError(errorText(e));
      setChecked(false);
      setConfirm(undefined);
      // A failed activation may have invalidated a damaged download.
      await update("status").then(setState, () => {});
    } finally {
      setBusy(undefined);
    }
  }

  const disabled = !!busy || state?.pending;
  const download = state?.available && state.staged !== state.available;
  return (
    <div className="setting-card" data-role="ui-update">
      <div className="setting-line">
        <div>
          <div className="setting-label">界面更新</div>
          <div className="setting-hint" role="status">
            {state && label(state.active)}
            {state?.pending ? " · 正在确认启动" : busy === "check" ? " · 正在检查…" : busy === "download" ? " · 正在下载并校验…" :
              download ? " · 可更新至 " + state?.available + "（" + ((state?.size ?? 0) / 1048576).toFixed(1) + " MB）" :
              state?.staged ? " · 已验证界面 " + state.staged : checked ? " · 当前桌面版暂无新界面" : ""}
          </div>
          {state?.note && <div className="setting-hint">{state.note}</div>}
        </div>
        {state?.enabled && !confirm && (
          <div className="row">
            {!!state.active && <button className="ghost small" disabled={disabled} onClick={() => setConfirm("rollback")}>回退</button>}
            <button className="ghost small" disabled={disabled} onClick={() => run("check")}>检查界面更新</button>
            {!!download && <button className="primary small" disabled={disabled} onClick={() => run("download", state.available!)}>下载界面包</button>}
            {!!state.staged && <button className="primary small" disabled={disabled} onClick={() => setConfirm("apply")}>应用更新</button>}
          </div>
        )}
      </div>
      {state && confirm && (
        <div className="setting-line">
          <div>
            <div className="setting-label">{confirm === "apply" ? "切换至 " + label(state.staged!) : "回退至 " + label(state.previous)}</div>
            <div className="setting-hint">刷新会关闭内嵌网页，请先保存表单、附件和终端中的工作。Hub 与后台 Agent 继续运行。</div>
          </div>
          <div className="row">
            <button className="ghost small" disabled={disabled} onClick={() => { setConfirm(undefined); setError(undefined); }}>取消</button>
            <button className="primary small" disabled={disabled} onClick={() => run(confirm, confirm === "apply" ? state.staged! : state.active)}>确认刷新</button>
          </div>
        </div>
      )}
      {error && <div style={{ padding: "0 16px 12px" }}><ErrorBox error={error} /></div>}
    </div>
  );
}
