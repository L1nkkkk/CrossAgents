import { useEffect, useRef, useState } from "react";
import { ChevronLeft, RefreshCw } from "lucide-react";
import type { WorkDetail } from "../../../../bindings/WorkDetail";
import type { RunDetail } from "../../../../bindings/RunDetail";
import type { ListRunsResponse } from "../../../../bindings/ListRunsResponse";
import type { ListWorksResponse } from "../../../../bindings/ListWorksResponse";
import type { TaskStatus } from "../../../../bindings/TaskStatus";
import { workIndex, workStates } from "../../../shared/workIndex";
import "../../../shared/workIndex.css";
import { extractErrorMessage, relativeTime } from "../store";
import type { HubTransport } from "../transport";
import type { Agent } from "../types";

const taskStates: Record<TaskStatus, string> = {
  pending: "待执行", running: "执行中", waiting_answer: "等待回复", verifying: "验证中",
  retrying: "重试中", escalated: "待处理", reviewing: "审核中", passed: "通过", merged: "已合并",
  failed: "失败", cancelled: "已取消", stalled: "停滞",
};

// Refresh only the visible page. Never show a late response from a different round or Hub.
function useRead<T>(transport: HubTransport | null, path: string, revision: number) {
  const [result, setResult] = useState<{ transport: HubTransport; path: string; value?: T; error?: string }>();
  useEffect(() => {
    if (!transport || !path) return;
    const controller = new AbortController();
    const { signal } = controller;
    void transport.request("GET", path, undefined, { signal }).then(reply => {
      if (signal.aborted) return;
      if (reply.status >= 400) throw new Error(extractErrorMessage(reply.status, reply.body));
      setResult({ transport, path, value: JSON.parse(reply.body) as T });
    }).catch(error => {
      if (!signal.aborted) setResult({ transport, path, error: String(error.message ?? error) });
    });
    return () => controller.abort();
  }, [transport, path, revision]);
  return result?.transport === transport && result?.path === path ? result : undefined;
}

export function WorkView({ transport, tick, agents, onOpenAgent, onOpenInbox }: {
  transport: HubTransport | null; tick: number; agents: Agent[];
  onOpenAgent: (id: string) => void; onOpenInbox: () => void;
}) {
  const [query, setQuery] = useState("");
  const [work, setWork] = useState("");
  const [run, setRun] = useState("");
  const [revision, refresh] = useState(0);
  const seenTick = useRef(tick);
  useEffect(() => {
    if (seenTick.current === tick) return;
    const timer = window.setTimeout(() => {
      seenTick.current = tick;
      refresh(v => v + 1);
    }, 400);
    return () => clearTimeout(timer);
  }, [tick]);
  const list = !work && !run;
  const groups = useRead<ListWorksResponse>(transport, list ? "/v1/works" : "", revision);
  const rounds = useRead<ListRunsResponse>(transport, list ? "/v1/runs" : "", revision);
  const detail = useRead<WorkDetail>(transport, work && !run ? "/v1/works/" + encodeURIComponent(work) : "", revision);
  const execution = useRead<RunDetail>(transport, run ? "/v1/runs/" + encodeURIComponent(run) : "", revision);
  const error = groups?.error || rounds?.error || detail?.error || execution?.error;
  const rows = workIndex(groups?.value?.works ?? [], rounds?.value?.runs ?? [], query);
  const group = detail?.value;
  const current = execution?.value?.run;
  const lead = group?.work.lead ?? current?.planner;
  const name = (id?: string | null) => agents.find(a => a.id === id)?.name;
  const loading = list ? !groups || !rounds : run ? !execution : !detail;
  return <>
    <div className="nav-bar">
      {!list && <button className="icon-btn" aria-label="返回" onClick={() => run ? setRun("") : setWork("")}><ChevronLeft size={20} /></button>}
      <div className="nav-title-wrap"><h1 className="nav-title">{list ? "Work 工作组" : run ? "任务进度" : "工作组轮次"}</h1></div>
      <button className="icon-btn" aria-label="刷新" onClick={() => refresh(v => v + 1)}><RefreshCw size={17} /></button>
    </div>
    <div className="page-scroll work-index" key={run || work || "list"}>
      {!transport ? <p>连接 Hub 后查看 Work</p> : error ? <p role="alert">{error}</p> : loading && <p>正在加载…</p>}
      {list && <>
        <input type="search" placeholder="搜索工作组、任务或项目" aria-label="搜索 Work" value={query} onChange={e => setQuery(e.target.value)} />
        {rows.map(row => <button key={row.id} className="work-entry" onClick={() => row.work ? setWork(row.id) : setRun(row.id)}>
          <strong>{row.title}</strong>
          <span className="work-state" data-state={row.latest?.status}>{row.latest ? workStates[row.latest.status] : "暂无轮次"}</span>
          <small>{row.repo} · {row.rounds} 轮 · {relativeTime(row.updated)}</small>
        </button>)}
        {!loading && !rows.length && !error && <p>{query ? "没有匹配的工作组" : "暂无 Work"}</p>}
      </>}
      {(group || current) && <>
        <h1>{group?.work.title ?? current?.title}</h1>
        {lead && name(lead) && <button className="work-link" onClick={() => onOpenAgent(lead)}>打开协调者会话 · {name(lead)}</button>}
      </>}
      {group && <>
        {group.runs.slice().sort((a, b) => b.created_at.localeCompare(a.created_at)).map(r =>
          <button className="work-entry" key={r.id} onClick={() => setRun(r.id)}>
            <strong>{r.title}</strong><span className="work-state" data-state={r.status}>{workStates[r.status]}</span>
            <small>{relativeTime(r.updated_at)}{r.summary && " · " + r.summary}</small>
          </button>)}
        {!group.runs.length && <p>暂无可打开的轮次</p>}
        {group.history.filter(r => r.deleted).map(r => <div className="work-entry" key={r.run_id}>
          <strong>{r.title}</strong><span className="work-state">已删除</span><small>{r.summary ?? r.note}</small>
        </div>)}
      </>}
      {current && execution?.value && <>
        <p>{workStates[current.status]} · {relativeTime(current.updated_at)}</p>
        {current.status === "awaiting_approval" && <button className="work-link" onClick={onOpenInbox}>查看待办</button>}
        <p style={{whiteSpace: "pre-wrap", overflowWrap: "anywhere"}}>{current.summary || current.request}</p>
        {execution.value.tasks.length ? execution.value.tasks.map(task =>
          <div key={task.id} className="work-entry">
            <strong>{task.title}</strong><span className="work-state" data-state={task.status}>{taskStates[task.status]}</span>
            <small>{name(task.assignee) ?? "待分配"}{name(task.reviewer) && " · 审核 " + name(task.reviewer)}</small>
          </div>) : current.plan?.map(task => <div key={task.key} className="work-entry"><strong>{task.title}</strong><span className="work-state">计划</span></div>)}
      </>}
    </div>
  </>;
}
