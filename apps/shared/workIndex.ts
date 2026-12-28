import type { Run } from "../../bindings/Run";
import type { Work } from "../../bindings/Work";

export const workStates = {
  planning: "规划中", awaiting_approval: "待审批", running: "执行中",
  paused: "已暂停", completed: "已完成", failed: "失败", cancelled: "已取消",
} satisfies Record<Run["status"], string>;

export type WorkEntry = {
  id: string; title: string; repo: string; node?: string | null; lead: string;
  updated: string; work?: Work; latest?: Run; rounds: number;
};

/** One entry per Work, plus legacy runs and runs with no visible parent. */
export function workIndex(works: Work[], runs: Run[], query = "") {
  const groups = new Map<string, WorkEntry>();
  for (const work of works) {
    groups.set(work.id, { ...work, work, updated: work.updated_at, rounds: 0 });
  }
  const rows = [...groups.values()];
  for (const run of runs) {
    const group = run.work_id && groups.get(run.work_id);
    if (!group) {
      rows.push({ id: run.id, title: run.title, repo: run.repo, node: run.node, lead: run.planner,
        latest: run, updated: run.updated_at, rounds: 1 });
      continue;
    }
    group.rounds++;
    if (!group.latest || run.created_at > group.latest.created_at) group.latest = run;
    if (run.updated_at > group.updated) group.updated = run.updated_at;
  }
  const q = query.trim().toLocaleLowerCase();
  return rows.filter(row => !q || [row.title, row.repo, row.node, row.latest?.title]
    .some(value => value?.toLocaleLowerCase().includes(q)))
    .sort((a, b) => b.updated.localeCompare(a.updated) || a.id.localeCompare(b.id));
}
