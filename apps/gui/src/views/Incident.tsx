import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { AgentExit } from "@bindings/AgentExit";
import { api, getBridge } from "../api";
import { CopyButton } from "../components";
import { PreviewDialog } from "../ReplyCode";
import { diagnose, diagnosisRequest, issueDraft, issuesUrl, issueUrl, type Diagnosis } from "../lib/incident";
import "./incident.css";

export function Incident({ message, exit, insert }: {
  message: string; exit?: AgentExit | null; insert?: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ReturnType<typeof issueDraft>>();
  const d = diagnose(message, exit);
  return <>
    <button type="button" className="incident-summary" onClick={() => setOpen(true)}>
      <span>初筛 · {d.category}</span><span>排查与反馈 ›</span>
    </button>
    {open && createPortal(<Review diagnosis={d} insert={insert} close={() => setOpen(false)} draft={draft} setDraft={setDraft} />, document.body)}
  </>;
}

function Review({ diagnosis: d, insert, close, draft, setDraft }: {
  diagnosis: Diagnosis; insert?: (text: string) => void; close: () => void;
  draft?: ReturnType<typeof issueDraft>; setDraft: (draft: ReturnType<typeof issueDraft>) => void;
}) {
  const [hub, setHub] = useState<string>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    void api.info().then(info => { if (live) setHub(info.version); }, () => {});
    return () => { live = false; };
  }, []);
  const prompt = diagnosisRequest(d);
  const { title, body } = draft ?? issueDraft(d, __BUILD__.version, hub);
  const url = issueUrl(title, body);
  const long = url.length > 6000;
  function openPage(destination: string) {
    const browser = getBridge()?.browser;
    if (browser?.openExternal) void browser.openExternal(destination).catch(() => setError(true));
    else window.open(destination, "_blank", "noopener,noreferrer");
  }
  return <PreviewDialog title="排查与反馈" close={close}>
    <div className="incident">
      <div className="incident-actions"><h3>排查与反馈</h3><button className="ghost small" onClick={close}>关闭</button></div>
      <section>
        <strong>{d.symptom}</strong>
        <div className="muted small">本地规则初筛 · {d.category} · 根因待确认</div>
        <p>{d.check}</p>
        <div className="incident-actions">
          {insert && <button className="primary small" onClick={() => { insert(prompt); close(); }}>将 AI 复核请求放入输入框</button>}
          <CopyButton className="ghost small" text={prompt} label="复制诊断请求" title="复制到可用的 AI 会话" />
        </div>
        <p className="muted small">发送后才会调用 AI。若本会话无法启动，可复制到其他会话。</p>
      </section>
      <details open={!!draft || d.key === "app"}>
        <summary>GitHub Issue 草稿</summary>
        <p>先对比相同环境下的原生 CLI 和 CrossAgents。若仅在 CrossAgents 中复现，请补齐最小步骤、对照结果和尝试次数。</p>
        <label>标题<input value={title} onChange={e => setDraft({ title: e.target.value, body })} /></label>
        <label>正文<textarea rows={12} value={body} onChange={e => setDraft({ title, body: e.target.value })} /></label>
        <p className="muted small">L1nkkkk/CrossAgents 是公开仓库。草稿默认不附原始日志。带入 GitHub 会将以上内容写入网址和浏览器历史，请先移除路径、密钥和私人信息。仍需在 GitHub 确认提交。切换会话前请复制草稿。</p>
        <div className="incident-actions">
          <button className="ghost small" onClick={() => openPage(issuesUrl + "?q=" + encodeURIComponent("is:issue " + d.symptom))}>查找类似 Issue</button>
          <CopyButton className="ghost small" text={body} label="复制正文" title="复制 Issue 正文" />
          <button className="primary small" disabled={!body.trim() || !title.trim()} onClick={() => openPage(long ? issuesUrl + "/new" : url)}>
            {long ? "打开空白 Issue" : "将草稿带到 GitHub ↗"}
          </button>
        </div>
        {long && <p className="muted small">草稿太长，无法通过链接带入。请先复制正文。</p>}
        {error && <p role="alert">外部浏览器未能打开，请复制草稿后手动打开 GitHub。</p>}
      </details>
    </div>
  </PreviewDialog>;
}
