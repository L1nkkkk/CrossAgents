// One explicit model switch in the conversation composer (`/model ...` or a confirmed
// candidate). The draft that triggered it is only cleared when it is still exactly what the
// person sees after the Hub answers; edits typed while the request was in flight stay, and a
// rejection or failed request leaves the draft untouched.

export type SessionSwitchOutcome<T> =
  | { ok: true; updated: T; draft: string; draftCleared: boolean }
  | { ok: false; error: string; draft: string; stale: boolean; cause?: unknown };

export async function runSessionModelSwitch<T>(input: {
  /** Current composer draft, read live before and after the request. */
  readDraft: () => string;
  /** The draft the `/model` command or candidate belonged to. */
  source?: string;
  /** Validates the switch; returns a reason to reject or the actual write to perform. */
  prepare: (draft: string) => { error: string } | { run: () => Promise<T> };
  /** Called when the draft changed before the request (to clear candidate UI). */
  onStale?: () => void;
}): Promise<SessionSwitchOutcome<T>> {
  const before = input.readDraft();
  if (input.source !== undefined && before !== input.source) {
    input.onStale?.();
    return {
      ok: false,
      error: "草稿已修改，原模型候选已失效，请重新输入 /model 并确认模型。",
      draft: before,
      stale: true,
    };
  }
  try {
    const plan = input.prepare(before);
    if ("error" in plan) {
      return { ok: false, error: plan.error, draft: input.readDraft(), stale: false };
    }
    const updated = await plan.run();
    const after = input.readDraft();
    const draftCleared = after === before;
    return { ok: true, updated, draft: draftCleared ? "" : after, draftCleared };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      draft: input.readDraft(),
      stale: false,
      cause: err,
    };
  }
}
