import type { AccountQuota } from "@bindings/AccountQuota";
import type { PluginInfo } from "@bindings/PluginInfo";
import type { Run } from "@bindings/Run";
import type { PlanReviewer } from "@bindings/PlanReviewer";
import type { SessionCandidate } from "@bindings/SessionCandidate";
import {
  accountsForNode,
  findModel,
  loginGroups,
  validateSelection,
  type CatalogView,
  type SelectionProblem,
} from "./accountCatalog.ts";
import { prettyModel } from "./models.ts";
import { wsKey } from "./projectView.ts";
import { newChatRequest, type ChatChoice } from "./sessionChoice.ts";
import { selectionActionError } from "./vendorSources.ts";
import { pluginBlock } from "./workerModels.ts";

export type Reviewer = { kind: "session"; id: string } | ({ kind: "model"; effort?: string } & ChatChoice);

// Absent means preserve the plan (including reviewer_fresh). Null means run default.
export type ReviewerOverrides = Partial<Record<string, Reviewer | null>>;
export async function approvalReviewers(
  keys: string[], choices: ReviewerOverrides,
  create: (pick: Extract<Reviewer, { kind: "model" }>) => Promise<string>,
) {
  const entries: [string, PlanReviewer | null][] = [];
  const templates = new Map<string, string>();
  for (const key of keys) {
    if (!Object.hasOwn(choices, key)) continue;
    const pick = choices[key];
    if (pick === undefined) continue;
    if (!pick) entries.push([key, null]);
    else if (pick.kind === "session") entries.push([key, { agent: pick.id, fresh: false }]);
    else {
      const signature = JSON.stringify([pick.plugin, pick.account, pick.model, pick.effort]);
      const agent = templates.get(signature) ?? await create(pick);
      templates.set(signature, agent);
      entries.push([key, { agent, fresh: true }]);
    }
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/**
 * Catalog refresh locks apply only when creating a new review session. Sending a review into
 * an existing session uses the project/session path and stays available while an unrelated
 * vendor catalog is refreshing or failed.
 */
export function reviewCreationBlocked(pick: Reviewer | undefined, refreshBlocked: boolean): boolean {
  return pick?.kind === "model" && refreshBlocked;
}

export type ReviewCatalogEntry = {
  plugin: PluginInfo;
  login?: AccountQuota["account"];
  blocked?: ReturnType<typeof pluginBlock>;
  /** A vendor-scoped background account/model re-read failure for this plugin generation. */
  refreshError?: string;
  /** The node/login-scoped catalog this group was built from. */
  view: CatalogView;
};

export type ReviewCatalogOptions = {
  node?: string | null;
  /** Resolves the current generation's vendor refresh failure, if any. */
  vendorError?: (plugin: PluginInfo) => string | undefined;
};

/** Keep a choice bound to its login, even if the account list changes while the menu is open. */
export function reviewCatalog(
  plugins: PluginInfo[],
  accounts: readonly AccountQuota[],
  options: ReviewCatalogOptions = {},
): ReviewCatalogEntry[] {
  const scoped = accountsForNode(accounts, options.node);
  return plugins.flatMap((plugin) => {
    const refreshError = options.vendorError?.(plugin);
    return loginGroups(plugin, scoped, options.node).map((group) => ({
      plugin: group.view.reasoning,
      login: group.login,
      blocked: pluginBlock(plugin, group.quota ? [group.quota] : []),
      view: group.view,
      ...(refreshError ? { refreshError } : {}),
    }));
  });
}

export type ReviewCatalog = ReturnType<typeof reviewCatalog>;

export function reviewEntry(catalog: ReviewCatalog, pick: Reviewer | undefined) {
  if (pick?.kind !== "model") return undefined;
  return catalog.find(({ plugin, login }) =>
    plugin.name === pick.plugin && login?.id === pick.account && plugin.models.includes(pick.model));
}

/**
 * Validates a saved or picked reviewer model against its exact login and catalog generation.
 * A removed model, removed login or unsupported effort stays as the original text and asks
 * for a new selection; it never falls back to another login or auto-clears the effort.
 */
export function reviewProblem(catalog: ReviewCatalog, pick: Reviewer | undefined): SelectionProblem | undefined {
  if (pick?.kind !== "model") return undefined;
  const candidates = catalog.filter((group) => group.plugin.name === pick.plugin);
  if (!candidates.length) {
    return {
      code: "missing-model",
      reason: `审核模型「${pick.model}」所属的厂商「${pick.plugin}」已不可用，请重新选择审核模型或会话。`,
      model: pick.model,
    };
  }
  const target = pick.account
    ? candidates.find((group) => group.login?.id === pick.account)
    : candidates.find((group) => !group.login);
  if (!target) {
    return {
      code: "missing-login",
      reason: `审核人已保存的登录「${pick.account ?? "默认登录"}」已不可用，请重新选择账号和审核模型。`,
      model: pick.model,
    };
  }
  if (target.refreshError) {
    return {
      code: "stale-catalog",
      reason: `${target.refreshError} 请重新选择审核模型或会话。`,
      model: pick.model,
    };
  }
  return validateSelection(target.view, pick.model, pick.effort);
}

/** The original saved/picked model name, even after it disappeared from the catalog. */
export function reviewModelLabel(catalog: ReviewCatalog, pick: Reviewer | undefined): string | undefined {
  if (pick?.kind !== "model") return undefined;
  const group = catalog.find((entry) =>
    entry.plugin.name === pick.plugin && (pick.account ? entry.login?.id === pick.account : !entry.login));
  const model = group ? findModel(group.view, pick.model) : undefined;
  return model?.name ?? prettyModel(pick.model);
}

/** A branch review is a chat in the existing repo. It never moves a session into a worktree. */
export function reviewSessions(sessions: SessionCandidate[], repo: string) {
  return sessions.filter(({ agent }) => wsKey(agent.cwd) === wsKey(repo)).map((s) => {
    const busy = s.busy_with || s.state === "busy" || ["starting", "running"].includes(s.agent.status);
    const blocked = busy ? s.busy_with || "会话正在工作"
      : !s.can_use && s.reason !== "cannot_move" ? "会话不可用" : undefined;
    return { agent: s.agent, blocked };
  });
}

export function reviewRequest(run: Pick<Run, "repo" | "title" | "node">, pick: Extract<Reviewer, { kind: "model" }>) {
  return {
    ...newChatRequest(pick, `审核 ${run.title}`, run.repo, pick.effort),
    ...(run.node ? { node: run.node } : {}),
  };
}

/** A creation conflict leaves the dialog's selection intact. A /chat conflict on an
 * existing session concerns the session claim and must not suggest changing the model. */
export async function createReviewSession(
  run: Pick<Run, "repo" | "title" | "node">,
  pick: Extract<Reviewer, { kind: "model" }>,
  createAgent: (request: ReturnType<typeof reviewRequest>) => Promise<{ id: string }>,
  refresh: () => void,
): Promise<string> {
  try {
    return (await createAgent(reviewRequest(run, pick))).id;
  } catch (err) {
    if (!(err instanceof Error && "status" in err && err.status === 409)) throw err;
    refresh();
    throw new Error(selectionActionError(err.message, err.status), { cause: err });
  }
}

export function reviewPrompt(run: Pick<Run, "title" | "base_branch" | "branch" | "repo">, focus: string) {
  if (!run.branch || !run.base_branch) throw new Error("没有可审核的分支");
  return [
    `请只读审核 Work「${run.title}」。`,
    `仓库：${run.repo}`,
    `请用 Git 比较 ${run.base_branch}...${run.branch}，以分支提交为准，忽略工作区未提交的改动。先记录审核的提交号。`,
    "不要修改文件、切换分支、提交或合并。如果无法读取分支，请说明原因并停止。",
    focus.trim() ? `重点关注：${focus.trim()}` : "",
    "请按严重程度列出问题、文件和行号、影响及修复建议。没有发现问题时请说明检查范围和剩余风险。",
  ].filter(Boolean).join("\n");
}

/** Keep the conflicting filenames, without the tool instructions intended for a run lead. */
export function landingMessage(message: string, run: Pick<Run, "base_branch" | "branch">) {
  const staged = message.includes("has staged changes on ");
  if (!message.includes("Landing refused.") || (!staged && !message.includes("has uncommitted changes on "))) return message;
  const files = message.split("\n").slice(1).join("\n").trim();
  const why = staged ? "有已暂存的改动，合并会一起提交这些文件" : "有未提交的改动，与待合并的文件重叠";
  return `未合并。${run.base_branch} 上${why}。请先处理这些改动。结果仍保留在 ${run.branch}，可以先审核。${files ? "\n" + files : ""}`;
}
