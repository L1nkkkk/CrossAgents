import type { Run } from "../../../bindings/Run";
import type { RunDetail } from "../../../bindings/RunDetail";
import type { ApproveRunRequest } from "../../../bindings/ApproveRunRequest";
import type { Agent } from "./types";
import type { ListPluginsResponse } from "../../../bindings/ListPluginsResponse";
import type { AccountQuota } from "../../../bindings/AccountQuota";
import { accountsForNode, loginGroups } from "../../gui/src/lib/accountCatalog.ts";
import type { HubTransport } from "./transport";
import { extractErrorMessage } from "./store.ts";

export type Pick = { value: string; model?: string; effort?: string; fresh?: boolean };
export type Assignment = { worker?: Pick; reviewer?: Pick };
export type Choices = Record<string, Assignment>;
// Use the same node/login-scoped catalog as desktop. A known-empty login stays empty.
export async function loadCatalog(t: HubTransport, run: Run, signal: AbortSignal) {
  const [plugins, quota] = await Promise.all([
    request<ListPluginsResponse>(t, pluginPath(run), undefined, signal),
    request<{ accounts: AccountQuota[] }>(t, "/v1/quota", undefined, signal),
  ]);
  const accounts = accountsForNode(quota.accounts, run.node);
  return plugins.plugins.flatMap((p) => {
    if (p.cli?.installed === false) return [];
    return loginGroups(p, accounts, run.node).flatMap(({ quota: q, login, view }) => {
      if (
        view.stale ||
        !view.models.length ||
        (q && (!q.status.logged_in || q.node_online === false || q.at_risk || q.egress_block))
      )
        return [];
      return [
        {
          value: "new:" + p.name + (login ? ":" + login.id : ""),
          plugin: p.name,
          account: login?.id,
          label: (p.display_name || p.name) + (login ? " · " + (login.label || login.id) : ""),
          models: view.models,
        },
      ];
    });
  });
}
export type PlanCatalog = Awaited<ReturnType<typeof loadCatalog>>;
export const pluginPath = (run: Run) => "/v1/plugins" + (run.node ? "?node=" + encodeURIComponent(run.node) : "");
export const runPath = (run: Run) => "/v1/runs/" + encodeURIComponent(run.id);

export async function request<T>(
  transport: HubTransport,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw Error("操作已取消");
  const res = await transport.request(body === undefined ? "GET" : "POST", path, body, { signal });
  if (res.status < 200 || res.status >= 300) throw Error(extractErrorMessage(res.status, res.body));
  return (res.body ? JSON.parse(res.body) : undefined) as T;
}

export function candidates(run: Run, agents: Agent[]) {
  return agents.filter(
    (a) =>
      !a.archived_at &&
      a.id !== run.planner &&
      a.id !== run.origin_chat_id &&
      (a.node || "local") === (run.node || "local"),
  );
}

export function planKey(r: Run) {
  return JSON.stringify([r.id, r.node, r.repo, r.status, r.plan, r.config]);
}

export async function verifyPlan(t: HubTransport, run: Run, signal: AbortSignal) {
  const latest = await request<RunDetail>(t, runPath(run), undefined, signal);
  if (run.status !== "awaiting_approval" || planKey(latest.run) !== planKey(run))
    throw Error("计划已变化，请刷新并重新核对。");
}

export async function approve(
  t: HubTransport,
  run: Run,
  choices: Choices,
  settings: PickSettings,
  cache: Map<string, string>,
  signal: AbortSignal,
) {
  const { parallel, minutes, land } = settings;
  if (!run.in_place && parallel && (!Number.isSafeInteger(+parallel) || +parallel < 1))
    throw Error("并行任务数必须是正整数");
  if (minutes && (!Number.isSafeInteger(+minutes) || +minutes < 1)) throw Error("分钟数必须是正整数");
  await verifyPlan(t, run, signal);
  const rows = run.plan.map((task) => ({ task, ...choices[task.key] }));
  const reviewing = rows.some((r) => r.reviewer?.value);
  if (reviewing) {
    const info = await request<{ features?: string[] }>(t, "/v1/info", undefined, signal);
    if (!info.features?.includes("plan_reviewers")) throw Error("请升级 Hub 后再指定审核人。");
  }
  const picks = rows.flatMap((r) => [r.worker, r.reviewer]).filter((p): p is Pick => !!p?.value);
  const people = candidates(run, (await request<{ agents: Agent[] }>(t, "/v1/agents", undefined, signal)).agents);
  const plugins = picks.some((p) => p.value.startsWith("new:")) ? await loadCatalog(t, run, signal) : [];
  for (const p of picks) {
    if (p.value === "default") continue;
    if (p.value.startsWith("id:")) {
      if (!people.some((a) => a.id === p.value.slice(3))) throw Error("所选会话已不可用，请重新选择。");
    } else {
      const model = plugins.find((v) => v.value === p.value)?.models.find((m) => m.id === p.model);
      if (!model || (p.effort && !model.effortLevels.includes(p.effort)))
        throw Error("模型或推理强度已变化，请刷新后重新选择。");
    }
  }
  function effective(p: Pick | undefined, original: string | null, fallback: string | null) {
    if (p?.value.startsWith("new:")) return undefined;
    if (p?.value.startsWith("id:")) return p.value.slice(3);
    if (p?.value === "default" || !original) return fallback;
    return people.find((a) => a.id === original || a.name === original)?.id;
  }
  for (const { task, worker, reviewer } of rows) {
    const id = effective(worker, task.assignee, run.config.worker);
    if (id && id === effective(reviewer, task.reviewer, run.config.reviewer))
      throw Error(task.title + " 的执行人与审核人不能相同。");
  }
  async function resolve(p: Pick, role: "worker" | "reviewer") {
    if (p.value === "default") return null;
    if (p.value.startsWith("id:")) return p.value.slice(3);
    const group = plugins.find((v) => v.value === p.value)!;
    const body = {
      plugin: group.plugin,
      model: p.model,
      role,
      driver: null,
      cwd: run.repo,
      node: run.node,
      config: { account: group.account, effort: p.effort || undefined },
      profile: {},
    };
    const key = JSON.stringify(body);
    const cached = cache.get(key);
    if (cached) return cached;
    const agent = await request<Agent>(t, "/v1/agents", body, signal);
    if (!agent?.id) throw Error("没有收到新会话编号，请检查会话列表。");
    cache.set(key, agent.id);
    return agent.id;
  }
  const assignees: NonNullable<ApproveRunRequest["assignees"]> = Object.create(null);
  const reviewers: NonNullable<ApproveRunRequest["reviewers"]> = Object.create(null);
  for (const { task, worker, reviewer } of rows) {
    if (worker?.value) assignees[task.key] = await resolve(worker, "worker");
    if (reviewer?.value) {
      const agent = await resolve(reviewer, "reviewer");
      reviewers[task.key] = agent ? { agent, fresh: reviewer.fresh ?? true } : null;
    }
  }
  await verifyPlan(t, run, signal);
  const policy = run.config.policy;
  const body: ApproveRunRequest = {
    assignees,
    ...(reviewing && { reviewers }),
    max_parallel: !run.in_place && parallel ? +parallel : null,
    policy:
      minutes !== "" || land !== ""
        ? {
            ...policy,
            land: land || policy.land,
            budget: { ...policy.budget, ...(minutes && { max_minutes: +minutes }) },
          }
        : null,
  };
  return request<RunDetail>(t, runPath(run) + "/approve", body, signal);
}

export type PickSettings = { parallel: string; minutes: string; land: "" | "manual" | "auto" | "pr" };
