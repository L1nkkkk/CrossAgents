// Model-dependent multi-step writes (a Work start, approving a plan) share one immediate
// validation entry. Before every write that depends on a selected model/effort/login the
// pending value is re-read from the latest connection/node snapshots and checked against the
// current catalog generation; if it became invalid the sequence stops before the next write
// and returns an explicit reselect reason. The caller keeps the original selections.
//
// Pure apart from the injected operations, so the delayed-response and mid-flight catalog
// changes are exercised directly in tests.

import type { Agent } from "@bindings/Agent";
import type { CreateAgentRequest } from "@bindings/CreateAgentRequest";
import type { ApproveRunRequest } from "@bindings/ApproveRunRequest";
import { approvalReviewers, reviewCatalog, reviewEntry, reviewProblem, type Reviewer, type ReviewerOverrides } from "./workReview.ts";
import type { RunDetail } from "@bindings/RunDetail";
import { catalogForAgent, sameNode, validateSelection } from "./accountCatalog.ts";
import { captureSubmissionScope, selectionGateProblem, submissionScopeChanged, type SelectionGateSources } from "./selectionGate.ts";
import { catalogRefreshBlockReason } from "./catalogSync.ts";
import { accountOf, effortOf, workerModelFor } from "./models.ts";
import { configWithPermission, permissionOf, type PermissionChoice } from "./permission.ts";
import {
  importLeadAndDeriveWorker,
  parseModelPick,
  reasoningWorkerRequest,
  workerAgentRequest,
  workerPickTarget,
  type ImportedWorkerPlan,
  type ReasoningChoice,
  type WorkerTarget,
} from "./workerModels.ts";

export type ModelChoiceRef = { plugin: string; model: string; account?: string };

/** A concrete model/effort/login value that a write is about to submit. */
export type PendingModelWrite = {
  plugin: string;
  account?: string;
  model?: string | null;
  effort?: string | null;
  node?: string | null;
  /** Agent name used to resolve an unbound login's catalog, when applicable. */
  agentName?: string;
  /** New agents cannot start on a signed-out login (planned task executor semantics). */
  requireLoggedIn?: boolean;
};

/**
 * The shared immediate validation for a pending model write. Returns why the value can no
 * longer be written (gate/read failure, removed login/model, unsupported effort) or undefined.
 */
export function pendingSelectionProblem(
  sources: SelectionGateSources,
  write: PendingModelWrite,
  options: { gate?: boolean } = {},
): string | undefined {
  if (options.gate !== false) {
    const gate = selectionGateProblem(sources, write.plugin);
    if (gate) return gate;
  }
  const plugin = (sources.plugins ?? []).find((entry) => entry.name === write.plugin);
  if (!plugin) return `找不到厂商「${write.plugin}」的模型目录，请重新选择模型或重试刷新模型目录。`;
  const node = write.node !== undefined ? write.node : sources.node;
  const accounts = sources.accounts ?? [];
  if (write.requireLoggedIn && write.account) {
    const login = accounts.find(
      (entry) =>
        entry.account.provider === write.plugin &&
        entry.account.id === write.account &&
        sameNode(entry.node, node),
    );
    if (!login) return `已保存的执行登录「${write.account}」已不可用，请重新选择账号和模型。`;
    if (!login.status.logged_in) return `已保存的执行登录「${write.account}」已退出登录，请重新选择账号和模型。`;
  }
  const view = catalogForAgent(
    plugin,
    { name: write.agentName ?? "", plugin: write.plugin, node },
    write.account,
    accounts,
    { accountsLoaded: true },
  );
  return validateSelection(view, write.model ?? null, write.effort ?? undefined)?.reason;
}

/** The effort an existing planner would actually be switched to, and whether a write happens. */
export function leadEffortWrite(
  agent: Agent | undefined,
  draft: { value?: string; explicit?: boolean } | undefined,
): { writes: boolean; wanted: string } | undefined {
  if (!agent || !draft) return undefined;
  const wanted = draft.value ?? "";
  if (!draft.explicit && !wanted) return { writes: false, wanted };
  return { writes: (effortOf(agent.config) ?? "") !== wanted, wanted };
}

/**
 * Vendors whose background re-read gates a new Work: imported lead, model-based lead,
 * an existing planner whose pending effort will actually be written, the worker template's
 * vendor when a new/overridden worker is created, and a model reviewer. An existing planner
 * whose effort is not written stays out of the gate (legacy behaviour).
 */
export function workVendorPlugins(spec: {
  importedPlugin?: string;
  leadModelPlugin?: string;
  plannerWritePlugin?: string;
  workerTemplateChosen: boolean;
  workerPlugin?: string;
  workerOverride: boolean;
  reviewerModelPlugin?: string;
}): string[] {
  const names: (string | undefined)[] = [];
  if (spec.importedPlugin) names.push(spec.importedPlugin);
  else if (spec.leadModelPlugin) names.push(spec.leadModelPlugin);
  if (spec.plannerWritePlugin) names.push(spec.plannerWritePlugin);
  if (!spec.workerTemplateChosen || spec.workerOverride) names.push(spec.workerPlugin);
  if (spec.reviewerModelPlugin) names.push(spec.reviewerModelPlugin);
  return [...new Set(names.filter((name): name is string => !!name))];
}

const AGENT_PROFILE = {
  display_name: null,
  title: null,
  avatar: null,
  avatar_image: null,
  color: null,
  persona: null,
};

function configFor(choice: ModelChoiceRef, effort?: string): CreateAgentRequest["config"] {
  return {
    ...(choice.account ? { account: choice.account } : {}),
    ...(effort ? { effort } : {}),
  };
}

function requestFor(
  role: "planner" | "worker" | "reviewer",
  choice: ModelChoiceRef,
  cwd: string,
  effort: string | undefined,
  permission: PermissionChoice | undefined,
  node: string | null,
): CreateAgentRequest {
  const config = permission === undefined ? configFor(choice, effort) : configWithPermission(configFor(choice, effort), permission);
  return {
    plugin: choice.plugin,
    driver: null,
    model: choice.model,
    role,
    cwd,
    config,
    profile: { ...AGENT_PROFILE },
    ...(node ? { node } : {}),
  };
}

export type SubmitLead =
  | { kind: "session"; agent: Agent }
  | { kind: "imported"; plugin: string; import: () => Promise<Agent> }
  | { kind: "existing"; agent: Agent; effort?: { value?: string; explicit?: boolean } }
  | { kind: "model"; choice: ModelChoiceRef; effort?: string };

export type SubmitReviewer =
  | { kind: "session"; agent?: Agent }
  | { kind: "model"; choice: ModelChoiceRef; effort?: string };

export type SubmitWorkInput = {
  where: string;
  node?: string | null;
  readSources: () => SelectionGateSources;
  /** Extra vendors to gate (already computed from the selection state). */
  pluginChecks: () => string[];
  lead: SubmitLead;
  /** Existing teammate chosen as the worker template. */
  chosenWorker?: Agent;
  /** Manual model/effort choice for the worker (new task-specific agent). */
  workerOverride?: ReasoningChoice;
  workerPermission?: PermissionChoice;
  reviewer?: SubmitReviewer;
  findReuse: (input: { choice: ModelChoiceRef; dir: string; excludeId?: string }) => Agent | undefined;
  createAgent: (request: CreateAgentRequest) => Promise<Agent>;
  setModel: (agentId: string, model: string | null, effort: string) => Promise<Agent>;
  applyPermission: (agent: Agent, permission: PermissionChoice) => Promise<unknown>;
  createRun: (input: { planner: Agent; worker: Agent; reviewer?: Agent }) => Promise<{ id: string }>;
};

export type SubmitWorkOutcome =
  | { ok: true; planner: Agent; worker: Agent; reviewer?: Agent; run: { id: string } }
  | { ok: false; error: string; stage: "import" | "lead" | "worker" | "reviewer" | "run" };

export async function submitWorkSequence(input: SubmitWorkInput): Promise<SubmitWorkOutcome> {
  const read = input.readSources;
  const node = input.node ?? null;
  const current = captureSubmissionScope(node, () => read().node);
  const workerPermission = input.workerPermission ?? null;

  const workerPluginName = (): string | undefined => {
    const lead = input.lead;
    if (input.chosenWorker) return input.chosenWorker.plugin;
    if (lead.kind === "imported") return lead.plugin;
    if (lead.kind === "existing" || lead.kind === "session") return lead.agent.plugin;
    return lead.choice.plugin;
  };

  const involvedPlugins = (extra: { workerPlugin?: string; reviewerPlugin?: string } = {}): string[] => {
    const names: (string | undefined)[] = [...input.pluginChecks()];
    const lead = input.lead;
    if (lead.kind === "imported") names.push(lead.plugin);
    else if (lead.kind === "model") names.push(lead.choice.plugin);
    else if (lead.kind === "existing" && leadEffortWrite(lead.agent, lead.effort)?.writes) names.push(lead.agent.plugin);
    if (!input.chosenWorker || input.workerOverride) names.push(workerPluginName());
    if (input.reviewer?.kind === "model") names.push(input.reviewer.choice.plugin);
    if (extra.workerPlugin) names.push(extra.workerPlugin);
    if (extra.reviewerPlugin) names.push(extra.reviewerPlugin);
    return [...new Set(names.filter((name): name is string => !!name))];
  };

  const checkInvolved = (extra: { workerPlugin?: string; reviewerPlugin?: string } = {}): string | undefined => {
    if (!current()) return submissionScopeChanged;
    const sources = read();
    const generic = selectionGateProblem(sources);
    if (generic) return generic;
    for (const plugin of involvedPlugins(extra)) {
      const reason = selectionGateProblem(sources, plugin);
      if (reason) return reason;
    }
    return undefined;
  };

  const fail = (
    stage: "import" | "lead" | "worker" | "reviewer" | "run",
    error: string,
  ): SubmitWorkOutcome => ({ ok: false, error, stage });

  // 1. Import first, then revalidate the derived executor against the actual login/catalog.
  if (!current()) return fail("lead", submissionScopeChanged);
  let importedLead: Agent | undefined;
  let importedPlan: ImportedWorkerPlan | undefined;
  if (input.lead.kind === "imported") {
    const imported = await importLeadAndDeriveWorker({
      importLead: input.lead.import,
      readSources: read,
      pluginChecks: () => involvedPlugins(),
      ...(input.chosenWorker ? { chosenWorker: input.chosenWorker } : {}),
      ...(input.workerOverride ? { workerOverride: input.workerOverride } : {}),
      node,
    });
    if (!current()) return fail("import", submissionScopeChanged);
    if (!imported.ok) return fail("import", imported.error);
    importedLead = imported.lead;
    importedPlan = imported.plan;
  }

  // 2. Lead: existing session keeps its binding; an existing planner only writes its effort
  // when a pending effort actually differs; otherwise a new planner agent is created.
  let planner: Agent | undefined;
  const lead = input.lead;
  if (lead.kind === "imported") {
    planner = importedLead!;
  } else if (lead.kind === "session") {
    planner = lead.agent;
  } else if (lead.kind === "existing") {
    const write = leadEffortWrite(lead.agent, lead.effort);
    if (write?.writes) {
      const gate = checkInvolved();
      if (gate) return fail("lead", `${gate} 请重新选择推理档位或清除该档位。`);
      const sources = read();
      const problem = pendingSelectionProblem(
        sources,
        {
          plugin: lead.agent.plugin,
          ...(accountOf(lead.agent) ? { account: accountOf(lead.agent) } : {}),
          model: lead.agent.model,
          effort: write.wanted,
          node,
          agentName: lead.agent.name,
        },
        { gate: false },
      );
      if (problem) return fail("lead", `${problem} 请重新选择推理档位或清除该档位。`);
      planner = await input.setModel(lead.agent.id, lead.agent.model, write.wanted);
    } else {
      const sources = read();
      const problem = pendingSelectionProblem(
        sources,
        {
          plugin: lead.agent.plugin,
          ...(accountOf(lead.agent) ? { account: accountOf(lead.agent) } : {}),
          model: lead.agent.model,
          effort: effortOf(lead.agent.config),
          node,
          agentName: lead.agent.name,
        },
        { gate: false },
      );
      if (problem) return fail("lead", `${problem} 请重新选择模型。`);
      planner = lead.agent;
    }
  } else {
    const gate = checkInvolved();
    if (gate) return fail("lead", `${gate} 请重新选择模型。`);
    const sources = read();
    const problem = pendingSelectionProblem(
      sources,
      {
        plugin: lead.choice.plugin,
        ...(lead.choice.account ? { account: lead.choice.account } : {}),
        model: lead.choice.model,
        effort: lead.effort,
        node,
      },
      { gate: false },
    );
    if (problem) return fail("lead", `${problem} 请重新选择模型。`);
    planner = await input.createAgent(
      requestFor("planner", lead.choice, input.where, lead.effort, undefined, node),
    );
  }

  // 3. Worker template (existing teammate or derived from the lead / plan).
  if (!current()) return fail("lead", submissionScopeChanged);
  const leadBeforeWorker = validateLeadFinal();
  if (leadBeforeWorker) return fail("lead", leadBeforeWorker);
  let workerTemplate: Agent | undefined = input.chosenWorker;
  // A manual choice is already the final worker target. Never create a default session
  // just to use it as a template for that choice.
  if (!workerTemplate && !input.workerOverride) {
    let workerChoice: ModelChoiceRef;
    if (importedLead) {
      workerChoice = importedPlan
        ? {
            plugin: importedPlan.worker.plugin,
            model: importedPlan.worker.model,
            ...(importedPlan.worker.account ? { account: importedPlan.worker.account } : {}),
          }
        : {
            plugin: importedLead.plugin,
            model: importedLead.model ?? "",
            ...(accountOf(importedLead) ? { account: accountOf(importedLead) } : {}),
          };
    } else {
      const sources = read();
      const plugin = (sources.plugins ?? []).find((entry) => entry.name === planner!.plugin);
      const view = catalogForAgent(
        plugin,
        { name: planner!.name, plugin: planner!.plugin, node },
        accountOf(planner!),
        sources.accounts ?? [],
        { accountsLoaded: sources.accounts !== undefined },
      );
      const models = view?.models.map((model) => model.id) ?? [];
      workerChoice = {
        plugin: planner!.plugin,
        model: workerModelFor(models, planner!.model ?? models[0] ?? ""),
        ...(accountOf(planner!) ? { account: accountOf(planner!) } : {}),
      };
    }
    if (!workerChoice.model) {
      return fail("worker", "默认执行会话没有可用的模型，请在「选项」中重新选择执行者或模型。");
    }
    const gate = checkInvolved({ workerPlugin: workerChoice.plugin });
    if (gate) return fail("worker", `${gate} 请在「选项」中重新选择执行者或模型。`);
    const beforeWorker = validateReviewer();
    if (beforeWorker) return fail("reviewer", beforeWorker);
    const sources = read();
    const problem = pendingSelectionProblem(
      sources,
      {
        plugin: workerChoice.plugin,
        ...(workerChoice.account ? { account: workerChoice.account } : {}),
        model: workerChoice.model,
        node,
      },
      { gate: false },
    );
    if (problem) return fail("worker", `${problem} 请在「选项」中重新选择执行者或模型。`);
    const excludeId = input.lead.kind === "session" ? input.lead.agent.id : undefined;
    const reused = input.findReuse({
      choice: workerChoice,
      dir: input.where,
      ...(excludeId ? { excludeId } : {}),
    });
    workerTemplate =
      reused ??
      (await input.createAgent(
        requestFor("worker", workerChoice, input.where, undefined, workerPermission, node),
      ));
    if (!current()) return fail("worker", submissionScopeChanged);
  }

  // For an override without a teammate, only the planner's vendor/login are inherited.
  const template = workerTemplate ?? planner;
  const validateWorker = (): string | undefined => {
    const override = input.workerOverride;
    if (!input.chosenWorker || override) {
      const gate = checkInvolved({ workerPlugin: template.plugin });
      if (gate) return `${gate} 请在「选项」中重新选择执行者或模型。`;
    }
    const problem = pendingSelectionProblem(
      read(),
      {
        plugin: template.plugin,
        account: accountOf(template),
        agentName: template.name,
        model: override ? override.model : template.model,
        effort: override ? override.effort : effortOf(template.config),
        requireLoggedIn: !!override,
        node,
      },
      { gate: false },
    );
    return problem ? `${problem} 请在「选项」中重新选择执行者或模型。` : undefined;
  };

  function validateReviewer(): string | undefined {
    const rev = input.reviewer;
    if (!rev || rev.kind !== "model") return undefined;
    const gate = checkInvolved({ reviewerPlugin: rev.choice.plugin });
    if (gate) return `${gate} 请在「选项」中重新选择审核模型。`;
    const sources = read();
    const problem = pendingSelectionProblem(
      sources,
      {
        plugin: rev.choice.plugin,
        ...(rev.choice.account ? { account: rev.choice.account } : {}),
        model: rev.choice.model,
        effort: rev.effort,
        node,
      },
      { gate: false },
    );
    return problem ? `${problem} 请在「选项」中重新选择审核模型。` : undefined;
  }

  function validateLeadFinal(): string | undefined {
    if (!planner) return undefined;
    if (lead.kind === "imported" || lead.kind === "session") return undefined;
    if (lead.kind === "model") {
      const gate = checkInvolved();
      if (gate) return `${gate} 请重新选择模型。`;
      const sources = read();
      const problem = pendingSelectionProblem(
        sources,
        {
          plugin: planner.plugin,
          ...(accountOf(planner) ? { account: accountOf(planner) } : {}),
          model: planner.model,
          effort: effortOf(planner.config),
          node,
        },
        { gate: false },
      );
      return problem ? `${problem} 请重新选择模型。` : undefined;
    }
    const write = leadEffortWrite(lead.agent, lead.effort);
    if (write?.writes) {
      const gate = checkInvolved();
      if (gate) return `${gate} 请重新选择推理档位或清除该档位。`;
      const sources = read();
      const problem = pendingSelectionProblem(
        sources,
        {
          plugin: planner.plugin,
          ...(accountOf(planner) ? { account: accountOf(planner) } : {}),
          model: planner.model,
          effort: write.wanted,
          node,
          agentName: planner.name,
        },
        { gate: false },
      );
      return problem ? `${problem} 请重新选择推理档位或清除该档位。` : undefined;
    }
    const sources = read();
    const problem = pendingSelectionProblem(
      sources,
      {
        plugin: lead.agent.plugin,
        ...(accountOf(lead.agent) ? { account: accountOf(lead.agent) } : {}),
        model: lead.agent.model,
        effort: effortOf(lead.agent.config),
        node,
        agentName: lead.agent.name,
      },
      { gate: false },
    );
    return problem ? `${problem} 请重新选择模型。` : undefined;
  }

  const checkpointBeforeWrite = (role: "worker" | "permission" | "reviewer" | "run") => {
    const suffix =
      role === "reviewer"
        ? " 请在「选项」中重新选择审核模型。"
        : role === "worker" || role === "permission"
          ? " 请在「选项」中重新选择执行者或模型。"
          : " 请重新选择模型。";
    const gate = checkInvolved();
    if (gate) return `${gate}${suffix}`;
    const leadProblem = validateLeadFinal();
    if (leadProblem) return leadProblem;
    const workerProblem = validateWorker();
    if (workerProblem) return workerProblem;
    const reviewerProblem = validateReviewer();
    if (reviewerProblem) return reviewerProblem;
    return undefined;
  };

  // 4. Manual worker override creates a task-specific worker from the template.
  let workerAgent: Agent;
  if (input.workerOverride) {
    if (!workerTemplate && !input.workerOverride.model) {
      return fail("worker", "默认执行会话没有可用的模型，请在「选项」中重新选择执行者或模型。");
    }
    const plan = checkpointBeforeWrite("worker");
    if (plan) return fail("worker", plan);
    const sources = read();
    const pluginInfo = (sources.plugins ?? []).find((entry) => entry.name === template.plugin);
    const view = catalogForAgent(
      pluginInfo,
      { name: template.name, plugin: template.plugin, node },
      accountOf(template),
      sources.accounts ?? [],
      { accountsLoaded: sources.accounts !== undefined },
    );
    const base = workerTemplate ?? workerAgentRequest(
      { plugin: template.plugin, account: accountOf(template), model: input.workerOverride.model! },
      input.where,
    );
    const built = reasoningWorkerRequest(
      base,
      input.where,
      input.workerOverride,
      view?.reasoning ?? pluginInfo,
    );
    workerAgent = await input.createAgent({
      ...built,
      config: configWithPermission(built.config, workerPermission),
      ...(node ? { node } : {}),
    });
    if (!current()) return fail("worker", submissionScopeChanged);
  } else {
    workerAgent = workerTemplate!;
  }

  // 5. Permission update only happens after the pending selections are still valid.
  if (workerPermission !== permissionOf(workerAgent)) {
    const problem = checkpointBeforeWrite("permission");
    if (problem) return fail("worker", problem);
    await input.applyPermission(workerAgent, workerPermission);
    if (!current()) return fail("worker", submissionScopeChanged);
  }

  // 6. Reviewer: model reviewer is a new agent creation; an existing session is kept.
  let reviewerAgent: Agent | undefined;
  if (input.reviewer?.kind === "session") {
    reviewerAgent = input.reviewer.agent;
  } else if (input.reviewer?.kind === "model") {
    const problem = checkpointBeforeWrite("reviewer");
    if (problem) return fail("reviewer", problem);
    reviewerAgent = await input.createAgent(
      requestFor("reviewer", input.reviewer.choice, input.where, input.reviewer.effort, undefined, node),
    );
    if (!current()) return fail("reviewer", submissionScopeChanged);
  }

  // 7. Before starting the run, revalidate every model-dependent selection once more (the
  // catalog or account snapshot can have changed while the reviewer was being created).
  const finalProblem = checkpointBeforeWrite("run");
  if (finalProblem) return fail("run", finalProblem);
  const run = await input.createRun({
    planner: planner!,
    worker: workerAgent,
    ...(reviewerAgent ? { reviewer: reviewerAgent } : {}),
  });
  if (!current()) return fail("run", submissionScopeChanged);
  return {
    ok: true,
    planner: planner!,
    worker: workerAgent,
    ...(reviewerAgent ? { reviewer: reviewerAgent } : {}),
    run,
  };
}

export type PlanTaskInput = {
  key: string;
  /** `""` default worker, `agent:<id>` teammate, `model:<plugin>/<model>` new worker. */
  pick: string;
  /** The teammate/fallback agent the pick refers to (for agent/default picks). */
  template?: Agent;
  /** A non-fresh assignment continues the original conversation with its bound model and effort. */
  reuseSession?: boolean;
  /** Manual model/effort override for this task. */
  override?: ReasoningChoice;
  permission: PermissionChoice;
};

export type ApprovePlanInput = {
  repo: string;
  node?: string | null;
  readSources: () => SelectionGateSources;
  lead?: { plugin: string; account?: string };
  tasks: readonly PlanTaskInput[];
  findExisting?: (input: { plugin: string; model: string; account?: string; node: string | null }) => Agent | undefined;
  findAgentById: (id: string) => Agent | undefined;
  createAgent: (request: CreateAgentRequest) => Promise<Agent>;
  applyPermission: (agent: Agent, permission: PermissionChoice) => Promise<unknown>;
  reviewers?: {
    choices: ReviewerOverrides;
    create: Parameters<typeof approvalReviewers>[2];
  };
  approveRun: (assignees: Record<string, string | null>, reviewers?: ApproveRunRequest["reviewers"]) => Promise<RunDetail>;
};

export type ApprovePlanOutcome =
  | { ok: true; run: RunDetail }
  | { ok: false; error: string };

/** Shared by the approval row and each pre-write check. The Hub decides whether an
 * existing conversation can take work. Only new workers need today's model catalog. */
export function planTaskProblem(
  task: PlanTaskInput,
  sources: SelectionGateSources,
  leadRef?: ApprovePlanInput["lead"],
): string | undefined {
  const parsed = parseModelPick(task.pick);
  if (task.reuseSession && !parsed && !task.override) return undefined;
  const refreshProblem = catalogRefreshBlockReason(sources.refresh);
  if (refreshProblem) return refreshProblem;
  const node = sources.node ?? null;
  let problem: string | undefined;
  if (parsed) {
    if (parsed.bound && !sameNode(parsed.node, node)) return submissionScopeChanged;
    const model = task.override?.model ?? parsed.model;
    const target = workerPickTarget({ ...parsed, model }, sources.accounts ?? [], leadRef, node);
    problem = pendingSelectionProblem(sources, {
      plugin: parsed.plugin,
      account: target.account,
      model,
      effort: task.override?.effort,
      node: parsed.bound ? (parsed.node ?? node) : node,
      requireLoggedIn: true,
    });
  } else if (task.template) {
    const { template, override } = task;
    problem = pendingSelectionProblem(sources, {
      plugin: template.plugin,
      account: accountOf(template),
      model: override?.model ?? template.model,
      effort: override ? override.effort : effortOf(template.config),
      node,
      requireLoggedIn: true,
    });
  } else if (task.override) {
    return "无法确定任务执行者，请重新选择执行者或模型。";
  }
  return problem ? `${problem} 请重新选择任务执行者或模型。` : undefined;
}

/** Keep the exact login, including an unbound pick. Existing sessions and default resets
 * only send identifiers and never depend on a model catalog. */
export function planReviewerProblem(pick: Reviewer | null | undefined, sources: SelectionGateSources) {
  if (pick?.kind !== "model") return undefined;
  const gate = selectionGateProblem(sources, pick.plugin);
  if (gate) return gate;
  const catalog = reviewCatalog(
    (sources.plugins ?? []).filter((p) => p.name === pick.plugin),
    sources.accounts ?? [],
    { node: sources.node },
  );
  const problem = reviewProblem(catalog, pick);
  if (problem) return problem.reason;
  const entry = reviewEntry(catalog, pick);
  if (!entry || entry.blocked) return "审核模型或账号已不可用，请重新选择";
  return undefined;
}

export async function approvePlanSequence(input: ApprovePlanInput): Promise<ApprovePlanOutcome> {
  const read = input.readSources;
  const node = input.node ?? null;
  const current = captureSubmissionScope(node, () => read().node);
  const leadRef = input.lead;

  const validateAll = (): string | undefined => {
    if (!current()) return submissionScopeChanged;
    const sources = read();
    for (const task of input.tasks) {
      const review = planReviewerProblem(input.reviewers?.choices[task.key], sources);
      if (review) return `task "${task.key}": ${review}`;
      const problem = planTaskProblem(task, sources, leadRef);
      if (problem) return problem;
    }
    return undefined;
  };

  const initial = validateAll();
  if (initial) return { ok: false, error: initial };

  const made = new Map<string, string>();
  const created = new Map<string, Agent>();
  const assignees: Record<string, string | null> = {};

  for (const task of input.tasks) {
    const parsed = parseModelPick(task.pick);
    const override = task.override;
    if (override) {
      const sources = read();
      const accounts = sources.accounts ?? [];
      const template = task.template;
      let base: Agent | CreateAgentRequest | undefined;
      let parsedTarget: WorkerTarget | undefined;
      if (template) {
        base = template;
      } else if (parsed) {
        parsedTarget = workerPickTarget(parsed, accounts, leadRef, node);
        base = workerAgentRequest(parsedTarget, input.repo);
      }
      if (!base) return { ok: false, error: "无法确定任务执行者，请重新选择" };
      const basePlugin = base.plugin;
      const pluginInfo = (sources.plugins ?? []).find((entry) => entry.name === basePlugin);
      const view = catalogForAgent(
        pluginInfo,
        { name: template?.name, plugin: basePlugin, node },
        accountOf(base),
        accounts,
        { accountsLoaded: true },
      );
      const built = reasoningWorkerRequest(base, input.repo, override, view?.reasoning ?? pluginInfo);
      const nodeForPick = parsed?.bound ? (parsed.node ?? "") : (node ?? "");
      const body: CreateAgentRequest = {
        ...built,
        config: configWithPermission(built.config, task.permission),
        ...(nodeForPick ? { node: nodeForPick } : {}),
      };
      const key = JSON.stringify([task.pick, body]);
      const known = made.get(key);
      if (known) {
        const problem = validateAll();
        if (problem) return { ok: false, error: problem };
        assignees[task.key] = known;
        continue;
      }
      const problem = validateAll();
      if (problem) return { ok: false, error: problem };
      const agent = await input.createAgent(body);
      if (!current()) return { ok: false, error: submissionScopeChanged };
      created.set(agent.id, agent);
      made.set(key, agent.id);
      assignees[task.key] = agent.id;
      continue;
    }
    if (!task.pick) {
      assignees[task.key] = null;
      continue;
    }
    if (task.pick.startsWith("agent:")) {
      assignees[task.key] = task.pick.slice("agent:".length);
      continue;
    }
    if (!parsed) return { ok: false, error: `无法识别的执行者选择：${task.pick}` };
    const knownPick = made.get(task.pick);
    if (knownPick !== undefined) {
      const problem = validateAll();
      if (problem) return { ok: false, error: problem };
      assignees[task.key] = knownPick;
      continue;
    }
    const problem = validateAll();
    if (problem) return { ok: false, error: problem };
    const sources = read();
    const target = workerPickTarget(parsed, sources.accounts ?? [], leadRef, node);
    const targetNode = target.node ?? node;
    const found = input.findExisting?.({
      plugin: target.plugin,
      model: target.model,
      ...(target.account ? { account: target.account } : {}),
      node: targetNode,
    });
    if (found) {
      made.set(task.pick, found.id);
      assignees[task.key] = found.id;
      continue;
    }
    const request = workerAgentRequest({ ...target, ...(targetNode ? { node: targetNode } : {}) }, input.repo);
    const agent = await input.createAgent({
      ...request,
      config: configWithPermission(request.config, task.permission),
      ...(targetNode ? { node: targetNode } : {}),
    });
    if (!current()) return { ok: false, error: submissionScopeChanged };
    created.set(agent.id, agent);
    made.set(task.pick, agent.id);
    assignees[task.key] = agent.id;
  }

  const beforeReview = validateAll();
  if (beforeReview) return { ok: false, error: beforeReview };
  const reviewers = input.reviewers;
  const overrides = reviewers && await approvalReviewers(
    input.tasks.map((task) => task.key),
    reviewers.choices,
    async (pick) => {
      const problem = validateAll();
      if (problem) throw new Error(problem);
      return reviewers.create(pick);
    },
  );

  for (const task of input.tasks) {
    const id = assignees[task.key];
    const agent = id ? (created.get(id) ?? input.findAgentById(id)) : undefined;
    if (!agent || permissionOf(agent) === task.permission) continue;
    const problem = validateAll();
    if (problem) return { ok: false, error: problem };
    await input.applyPermission(agent, task.permission);
    if (!current()) return { ok: false, error: submissionScopeChanged };
  }

  const finalProblem = validateAll();
  if (finalProblem) return { ok: false, error: finalProblem };
  const run = await input.approveRun(assignees, overrides);
  if (!current()) return { ok: false, error: submissionScopeChanged };
  return { ok: true, run };
}
