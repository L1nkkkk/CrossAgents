// The Home composer's candidate/draft flow: a candidate list (`/model ...` or `@...`) belongs
// to the exact draft text that produced it. Editing the draft invalidates the list; a stale
// candidate can never rewrite the draft, send old text or switch a model. Creation failure
// (including 409) keeps the person's draft and the candidate so they can reselect/retry.

import {
  validateModelCandidate,
  validateSelection,
  type CatalogModel,
  type CatalogView,
  type ModelCandidateScope,
  type SelectionProblem,
} from "./accountCatalog.ts";
import {
  retainSubmittedDraft,
  type DraftFileLike,
  type DraftRefLike,
  type DraftSnapshot,
  type RetainedDraft,
} from "./draftSnapshot.ts";

/** An absent preference inherits the planner's effort. The saved empty string clears it.
 * Keep raw values even when the current menu can no longer highlight them. */
export function homeEffortDraft(saved: unknown) {
  return typeof saved === "string" ? { value: saved, explicit: true } : { value: "", explicit: false };
}

export type PendingModelHit = {
  plugin: string;
  account?: string;
  model: CatalogModel;
  rank: number;
  index: number;
  scope?: ModelCandidateScope;
};

export type HomeModelChoices<H extends { plugin: string; account?: string; model: { id: string }; scope?: ModelCandidateScope } = PendingModelHit> = {
  query: string;
  hits: H[];
  /** The exact draft text that produced these candidates. */
  source: string;
  leading?: { rest: string };
};

/** Candidate lists only survive while the draft is still the text that opened them. */
export function homeChoicesForDraft<C extends { source: string }>(
  choices: C | undefined,
  draft: string,
): C | undefined {
  return choices && choices.source === draft ? choices : undefined;
}

export type ConfirmedHomeCandidate =
  | { ok: true; choice: { plugin: string; account?: string; model: string }; text: string }
  | { ok: false; error: string };

/**
 * Confirms an `@` candidate against the draft that opened it, the gate for the current
 * connection/node/generation, the candidate's bound scope and the current login catalog.
 */
export function confirmLeadingCandidate(input: {
  choices: Pick<HomeModelChoices, "source" | "leading"> | undefined;
  draft: string;
  hit: Pick<PendingModelHit, "plugin" | "account" | "model" | "scope">;
  gateProblem?: string;
  currentView: CatalogView | undefined;
  effort?: string;
}): ConfirmedHomeCandidate {
  const { choices, draft, hit } = input;
  if (!choices?.leading) {
    return { ok: false, error: "模型候选已失效，请重新输入并选择模型。" };
  }
  if (draft !== choices.source) {
    return { ok: false, error: "草稿已修改，原模型候选已失效，请重新输入并选择模型。" };
  }
  if (input.gateProblem) return { ok: false, error: input.gateProblem };
  const candidateProblem = validateModelCandidate(
    {
      plugin: hit.plugin,
      ...(hit.account ? { account: hit.account } : {}),
      model: hit.model.id,
      scope: hit.scope,
    },
    input.currentView,
  );
  if (candidateProblem) {
    return { ok: false, error: candidateProblem.reason };
  }
  const choice = {
    plugin: hit.plugin,
    model: hit.model.id,
    ...(hit.account ? { account: hit.account } : {}),
  };
  const selectionProblem = validateSelection(input.currentView, choice.model, input.effort);
  if (selectionProblem) {
    return { ok: false, error: `${selectionProblem.reason} 请重新选择模型。` };
  }
  return { ok: true, choice, text: choices.leading.rest };
}

export type LeadingCandidateOutcome<F extends DraftFileLike = DraftFileLike, R extends DraftRefLike = DraftRefLike> =
  | { outcome: "sent"; draft: string; retained?: RetainedDraft<F, R> }
  | { outcome: "rejected"; error: string; draft: string }
  | { outcome: "failed"; error?: string; draft: string };

/**
 * The real click handler's flow: confirm, then create. The draft and candidate state are only
 * cleared after creation succeeds; a rejection or failed creation (e.g. Hub 409) returns the
 * unchanged draft and an explicit reselect reason. When `snapshot`/`readCurrent` are given,
 * clearing is bound to the submitted snapshot: new text/files/refs entered while the create
 * request is in flight are retained in `retained`.
 */
export async function runHomeLeadingCandidate<
  F extends DraftFileLike = DraftFileLike,
  R extends DraftRefLike = DraftRefLike,
>(input: {
  choices: Pick<HomeModelChoices, "source" | "leading"> | undefined;
  draft: string;
  hit: Pick<PendingModelHit, "plugin" | "account" | "model" | "scope">;
  gateProblem?: string;
  currentView: CatalogView | undefined;
  effort?: string;
  /** Composer state captured when the candidate was clicked. */
  snapshot?: DraftSnapshot<F, R>;
  /** Composer state read again after the await so edits made meanwhile survive. */
  readCurrent?: () => DraftSnapshot<F, R>;
  create: (choice: { plugin: string; account?: string; model: string }, text: string) => Promise<{ ok: boolean; error?: string }>;
}): Promise<LeadingCandidateOutcome<F, R>> {
  const confirmed = confirmLeadingCandidate(input);
  if (!confirmed.ok) {
    return { outcome: "rejected", error: confirmed.error, draft: input.draft };
  }
  try {
    const result = await input.create(confirmed.choice, confirmed.text);
    if (!result.ok) {
      return {
        outcome: "failed",
        ...(result.error ? { error: result.error } : {}),
        draft: input.draft,
      };
    }
    const submitted: DraftSnapshot<F, R> = input.snapshot ?? {
      text: input.draft,
      files: [],
      refs: [],
    };
    const current = input.readCurrent ? input.readCurrent() : submitted;
    const retained = retainSubmittedDraft(submitted, current);
    return { outcome: "sent", draft: retained.text, retained };
  } catch (err) {
    return {
      outcome: "failed",
      error: err instanceof Error ? err.message : String(err),
      draft: input.draft,
    };
  }
}

/** Validates a saved/explicit choice against the current view, keeping the selection reason. */
export function selectionProblemForChoice(
  view: CatalogView | undefined,
  model: string | null | undefined,
  effort?: string,
): SelectionProblem | undefined {
  return validateSelection(view, model, effort);
}
