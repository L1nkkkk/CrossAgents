import { useEffect, useRef, useState } from "react";
import type { Run } from "../../../../bindings/Run";
import type { Agent } from "../types";
import type { HubTransport } from "../transport";
import {
  approve,
  candidates,
  loadCatalog,
  pluginPath,
  request,
  runPath,
  verifyPlan,
  type PlanCatalog,
  type Pick,
  type Choices,
  type PickSettings,
} from "../workPlan";

function RolePicker({
  label,
  original,
  fallback,
  people,
  plugins,
  choice,
  change,
}: {
  label: string;
  original: string;
  fallback: string;
  people: Agent[];
  plugins: PlanCatalog;
  choice?: Pick;
  change: (choice: Pick) => void;
}) {
  const plugin = plugins.find((p) => p.value === choice?.value);
  const efforts = plugin?.models.find((m) => m.id === choice?.model)?.effortLevels ?? [];
  const selected = choice?.value ?? "";
  const agent = people.find((a) => "id:" + a.id === selected);
  return (
    <div className="work-pick">
      <label>
        {label}
        <select aria-label={label} value={selected} onChange={(e) => change({ value: e.target.value })}>
          <option value="">计划 · {original}</option>
          <option value="default">默认 · {fallback}</option>
          {selected && selected !== "default" && !agent && !plugin && (
            <option disabled value={selected}>
              已不可用，请重新选择
            </option>
          )}
          <optgroup label="已有会话">
            {people.map((a) => (
              <option key={a.id} value={"id:" + a.id}>
                {a.name} · {a.model || a.plugin}
              </option>
            ))}
          </optgroup>
          <optgroup label="新建模型会话">
            {plugins.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label} · 选模型
              </option>
            ))}
          </optgroup>
        </select>
      </label>
      {plugin && choice && (
        <div className="work-fields">
          <select
            aria-label={label + "模型"}
            value={choice.model || ""}
            onChange={(e) => change({ value: selected, model: e.target.value })}
          >
            <option value="">选择模型</option>
            {plugin.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id}
              </option>
            ))}
          </select>
          <select
            aria-label={label + "推理强度"}
            value={choice.effort || ""}
            disabled={!efforts.length}
            onChange={(e) => change({ ...choice, effort: e.target.value })}
          >
            <option value="">默认强度</option>
            {efforts.map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </div>
      )}
      {agent && label === "审核人" && choice && (
        <label>
          <input
            type="checkbox"
            checked={choice.fresh === false}
            onChange={(e) => change({ ...choice, fresh: !e.target.checked })}
          />{" "}
          沿用此会话的上下文
        </label>
      )}
    </div>
  );
}

export function PlanApproval({
  run,
  transport,
  agents,
  refresh,
}: {
  run: Run;
  transport: HubTransport;
  agents: Agent[];
  refresh: () => void;
}) {
  const [choices, choose] = useState<Choices>({});
  const [settings, configure] = useState<PickSettings>({ parallel: "", minutes: "", land: "" });
  const [reason, explain] = useState("");
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const [plugins, setPlugins] = useState<PlanCatalog>([]);
  const [catalogError, warn] = useState("");
  const cache = useRef(new Map<string, string>());
  const active = useRef<AbortController | null>(null);
  const people = candidates(run, agents);
  const path = pluginPath(run);
  useEffect(() => {
    const ctrl = new AbortController();
    loadCatalog(transport, run, ctrl.signal)
      .then((res) => {
        if (!ctrl.signal.aborted) setPlugins(res);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) warn("模型目录暂不可用，仍可选择已有会话。");
      });
    return () => {
      ctrl.abort();
      active.current?.abort();
    };
  }, [transport, path]);
  async function submit(reject: boolean) {
    if (active.current || (reject && !reason.trim())) return;
    const ctrl = (active.current = new AbortController());
    setBusy(true);
    fail("");
    try {
      if (reject) {
        await verifyPlan(transport, run, ctrl.signal);
        await request(transport, runPath(run) + "/reject", { reason: reason.trim() }, ctrl.signal);
      } else {
        await approve(transport, run, choices, settings, cache.current, ctrl.signal);
      }
      if (!ctrl.signal.aborted) refresh();
    } catch (e) {
      if (!ctrl.signal.aborted) {
        fail(String(e instanceof Error ? e.message : e));
        setBusy(false);
        active.current = null;
      }
    }
  }
  const name = (id: string | null) => agents.find((a) => a.id === id)?.name || id || "不指定";
  return (
    <fieldset className="work-form" disabled={busy}>
      <legend>计划待审批 · {run.plan.length} 项任务</legend>
      {catalogError && <p>{catalogError}</p>}
      {run.plan.map((task, index) => (
        <section className="work-box" key={task.key}>
          <strong>
            {index + 1}. {task.title}
          </strong>
          <small>
            {task.key}
            {task.depends_on?.length ? " · 等待 " + task.depends_on.join("、") : ""}
          </small>
          <details>
            <summary>任务规格</summary>
            <p>{task.spec?.goal}</p>
            {task.spec?.acceptance?.map((cmd, i) => (
              <pre key={i}>{cmd}</pre>
            ))}
            <details>
              <summary>完整范围与限制</summary>
              <pre>{JSON.stringify(task.spec, null, 2)}</pre>
            </details>
          </details>
          {(["worker", "reviewer"] as const).map((role) => {
            const worker = role === "worker";
            const fallback = name(worker ? run.config.worker : run.config.reviewer);
            return (
              <RolePicker
                key={role}
                label={worker ? "执行人" : "审核人"}
                original={(worker ? task.assignee : task.reviewer) || fallback}
                fallback={fallback}
                people={people}
                plugins={plugins}
                choice={choices[task.key]?.[role]}
                change={(pick) => choose((old) => ({ ...old, [task.key]: { ...old[task.key], [role]: pick } }))}
              />
            );
          })}
          <small>{task.fresh === false ? "执行人沿用原会话" : "执行人使用新上下文"} · 指定模型将创建会话</small>
        </section>
      ))}
      <details className="work-box">
        <summary>并行、预算与合并策略</summary>
        <div className="work-fields">
          {!run.in_place && (
            <label>
              并行任务数
              <input
                inputMode="numeric"
                placeholder={String(run.config.max_parallel)}
                value={settings.parallel}
                onChange={(e) => configure({ ...settings, parallel: e.target.value })}
              />
            </label>
          )}
          <label>
            时限（分钟）
            <input
              inputMode="numeric"
              placeholder={String(run.config.policy.budget.max_minutes ?? "不限")}
              value={settings.minutes}
              onChange={(e) => configure({ ...settings, minutes: e.target.value })}
            />
          </label>
        </div>
        {!run.in_place && (
          <label>
            合并策略
            <select
              value={settings.land}
              onChange={(e) => configure({ ...settings, land: e.target.value as PickSettings["land"] })}
            >
              <option value="">保留原设置 · {run.config.policy.land}</option>
              <option value="manual">手动合并</option>
              <option value="auto">自动合并</option>
              <option value="pr">创建 PR</option>
            </select>
          </label>
        )}
      </details>
      {error && <p role="alert">{error}</p>}
      <button
        className="action-primary"
        disabled={!run.plan.length || !!reason.trim()}
        onClick={() => void submit(false)}
      >
        {busy ? "正在提交…" : "批准并开工"}
      </button>
      <details className="work-box">
        <summary>驳回并要求修改</summary>
        <textarea
          aria-label="驳回原因"
          rows={3}
          placeholder="写明需要修改的任务和原因"
          value={reason}
          onChange={(e) => explain(e.target.value)}
        />
        <button className="work-link" disabled={!reason.trim()} onClick={() => void submit(true)}>
          提交驳回
        </button>
      </details>
    </fieldset>
  );
}
