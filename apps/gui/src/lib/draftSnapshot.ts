// Snapshot-based composer clearing. A successful send or model switch may only remove the
// text, files and session refs that were part of the submitted snapshot; anything typed,
// attached or referenced while the request was in flight stays in the composer, and a failed
// request never clears anything.

/** A held file is identified by its unique composer key. */
export type DraftFileLike = { key: number };
/** Changing mode or adding a reference again creates a new immutable instance. */
export type DraftRefLike = { agentId: string };

export type DraftSnapshot<F extends DraftFileLike = DraftFileLike, R extends DraftRefLike = DraftRefLike> = {
  text: string;
  files: readonly F[];
  refs: readonly R[];
};

export type RetainedDraft<F extends DraftFileLike = DraftFileLike, R extends DraftRefLike = DraftRefLike> = {
  /** Composer text after the submit: new text when edited meanwhile, otherwise "". */
  text: string;
  /** Current files minus the submitted ones. */
  files: F[];
  /** Current references minus the submitted ones. */
  refs: R[];
  /** True when the submitted text was still there and is cleared. */
  textCleared: boolean;
  /** Keys of submitted files still present; remove them from the composer. */
  removedFileKeys: number[];
  /** The submitted reference instances still present in the composer. */
  removedRefs: R[];
};

export function captureDraft<F extends DraftFileLike, R extends DraftRefLike>(
  text: string,
  files: readonly F[],
  refs: readonly R[],
): DraftSnapshot<F, R> {
  return { text, files: [...files], refs: [...refs] };
}

/**
 * Applies a successful submit to the *current* composer state using the *submitted* snapshot:
 * only submitted pieces are removed. Returns the values the composer should now hold and the
 * exact items to remove from the live hooks.
 */
export function retainSubmittedDraft<F extends DraftFileLike, R extends DraftRefLike>(
  submitted: DraftSnapshot<F, R>,
  current: DraftSnapshot<F, R>,
): RetainedDraft<F, R> {
  const sentFiles = new Set(submitted.files.map((file) => file.key));
  const sentRefs = new Set(submitted.refs);
  const removedFileKeys = current.files.filter((file) => sentFiles.has(file.key)).map((file) => file.key);
  const removedRefs = current.refs.filter((ref) => sentRefs.has(ref));
  const textCleared = current.text === submitted.text;
  return {
    text: textCleared ? "" : current.text,
    files: current.files.filter((file) => !sentFiles.has(file.key)),
    refs: current.refs.filter((ref) => !sentRefs.has(ref)),
    textCleared,
    removedFileKeys,
    removedRefs,
  };
}
