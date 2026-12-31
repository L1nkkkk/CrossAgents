import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Agent } from "@bindings/Agent";
import { api } from "../api";
import { sessionHref } from "../components";
import { onHubEvent, useConnectionStatus } from "../hub";
import { currentConnectionScope } from "../lib/connectionScope";
import { canReview, diagnose, diagnosisRequest } from "../lib/incident";
import { PreviewDialog } from "../ReplyCode";
import "./incident.css";

type Watch = { target: string; after: number; scope: string };

export function IncidentWatch({ agent, agents, cursor, open, close }: {
  agent: Agent; agents: Agent[]; cursor: number; open: boolean; close: () => void;
}) {
  const [choice, setChoice] = useState("");
  const [watch, setWatch] = useState<Watch>();
  const [notice, setNotice] = useState<{ text: string; link?: string }>();
  const status = useConnectionStatus();
  const used = useRef<Watch | undefined>(undefined);
  const eligible = (id: string) => agents.find(a => a.id === id && canReview(agent, a));

  // No persisted or background subscription. A single new live error consumes
  // the request before any I/O, including if delivery fails or events repeat.
  useEffect(() => {
    if (!watch || watch === used.current) return;
    const target = agents.find(a => a.id === watch.target && canReview(agent, a));
    function cancel() {
      used.current = watch;
      setWatch(undefined);
      setNotice({ text: "连接或复核会话状态已改变，本次自动复核已取消。" });
    }
    if (!target || agent.archived_at || status !== "connected" || watch.scope !== currentConnectionScope()) {
      cancel();
      return;
    }
    return onHubEvent(event => {
      if (used.current === watch || event.seq <= watch.after) return;
      if (currentConnectionScope() !== watch.scope ||
          (event.type === "agent.status_changed" && event.data.id === target.id && event.data.to !== "idle") ||
          (event.type === "agent.removed" && event.data.id === target.id)) return cancel();
      if (event.type !== "agent.error" || event.data.id !== agent.id) return;
      used.current = watch;
      setWatch(undefined);
      const summary = diagnose(event.data.message);
      setNotice({ text: "正在请求 AI 复核…" });
      void api.sendMessage(target.id, { text: diagnosisRequest(summary, true) }).then(
        () => setNotice({ text: "已请求 " + target.name + " 复核，前往查看", link: sessionHref(target) }),
        () => setNotice({ text: "未能确认 AI 复核请求送达，请检查目标会话。不会自动重试。" }),
      );
    });
  }, [watch, agent, agents, status]);

  return <>
    {watch && <div className="review-notice">下次报错交给 {eligible(watch.target)?.name} 复核一次
      <button className="ghost tiny" onClick={() => { used.current = watch; setWatch(undefined); }}>取消</button>
    </div>}
    {notice && <div className="review-notice" role="status">
      {notice.link ? <a href={notice.link}>{notice.text}</a> : notice.text}
      <button className="ghost tiny" onClick={() => setNotice(undefined)}>关闭</button>
    </div>}
    {open && createPortal(<PreviewDialog title="故障自动复核" close={close}>
      <div className="incident incident-watch">
        <h3>故障自动复核</h3>
        <p>保持当前会话打开。下次收到会话报错时，向同一节点和工作目录的指定空闲会话发送一次诊断请求，可能产生模型费用。</p>
        <label>复核会话
          <select value={choice} onChange={e => setChoice(e.target.value)}>
            <option value="">请选择空闲会话</option>
            {agents.filter(a => canReview(agent, a)).map(a =>
              <option key={a.id} value={a.id}>{a.name} · {a.model || a.plugin}</option>)}
          </select>
        </label>
        {!agents.some(a => canReview(agent, a)) && <p>暂无可用会话。可在同一工作目录另开一个会话。</p>}
        <p className="muted small">仅发送固定的故障类别与检查建议，不附原始日志、聊天或文件。AI 在所选会话中回复，必要时起草 Issue。不会自动发布。切走或断开连接后取消。</p>
        <div className="incident-actions">
          <button className="ghost small" onClick={close}>返回</button>
          <button className="primary small" disabled={!eligible(choice) || status !== "connected"}
            onClick={() => {
              setWatch({ target: choice, after: cursor, scope: currentConnectionScope() });
              setNotice(undefined);
              close();
            }}>启用一次</button>
        </div>
      </div>
    </PreviewDialog>, document.body)}
  </>;
}
