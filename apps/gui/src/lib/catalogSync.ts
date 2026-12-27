/**
 * One shared "catalog is being refreshed" coordinator. Vendor-source actions (sync / install /
 * rollback), 409 conflicts and stale revision conflicts start a refresh epoch that stays locked
 * until the plugin/account readers actually used by every picker have re-read the new generation.
 * The run lives here, not in a settings page, so leaving that page cannot unlock or cancel it.
 * Late responses from older epochs are ignored, and a failed read stays visibly blocked until a
 * retry succeeds.
 */

import { useSyncExternalStore } from "react";

export type CatalogRefreshPhase = "idle" | "refreshing" | "failed";

/** A background account/model re-read that failed for one vendor in one catalog generation. */
export type VendorCatalogFailure = {
  revision?: string;
  error?: string;
};

/** The source status's own account-model re-read state for one vendor and generation. */
export type VendorOverlayStatus = {
  refresh: "pending" | "ready" | "failed";
  revision?: string;
  error?: string;
};

export type VendorCatalogStatus = {
  /**
   * The current connection's `/vendor-sources` status has been confirmed (or the Hub is an
   * older one without the route/field, treated as legacy with no overlays). False while the
   * first status read is in flight or after a temporary read failure.
   */
  confirmed: boolean;
  /** A temporary read failure (never set for an old Hub without the route/field). */
  error?: string;
  /** Per-vendor overlay states for the current connection. */
  overlays: Record<string, VendorOverlayStatus>;
};

export type CatalogRefreshState = {
  /** True while a refresh is in flight. */
  pending: boolean;
  /**
   * True whenever submission must wait: refreshing, failed and waiting for a retry, or the
   * current connection's vendor-source status is not confirmed yet.
   */
  blocked: boolean;
  phase: CatalogRefreshPhase;
  error?: string;
  epoch: number;
  /** The shared vendor-source write that currently holds the source-action mutex. */
  sourceKey?: string;
  /**
   * Vendor-source status for the current connection. Pending/failed overlays gate only their
   * own vendor; an unconfirmed status gates new selections globally until it settles.
   */
  vendorStatus: VendorCatalogStatus;
};

export type OverlayRefreshSnapshot = {
  name: string;
  refresh: "pending" | "ready" | "failed";
  refresh_error?: string;
  status?: { revision?: string };
};

export type VendorSourcesRefreshSnapshot = {
  model_overlays_v1?: OverlayRefreshSnapshot[];
};

export type CatalogReadResult = {
  ok: boolean;
  error?: string;
  /** The read was superseded by a newer one; ask again rather than treating it as failure. */
  aborted?: boolean;
};

export type CatalogReader = {
  name: string;
  reload: () => Promise<CatalogReadResult | void>;
  /** True when this reader currently holds a generation that conflicts with another reader. */
  stale?: () => boolean;
};

export type CatalogRefreshOptions = {
  /** Runs before readers reload (for example waiting for the Hub's account re-read to finish). */
  ready?: () => Promise<CatalogReadResult | void>;
  /** Injection seam for tests; defaults to the registered readers. */
  readers?: readonly CatalogReader[];
  /** How many times to re-read a conflicting/failed generation; defaults to 4 rounds. */
  maxRounds?: number;
  /** Delay between rounds; defaults to 200 ms (0 in tests). */
  retryDelayMs?: number;
};

const LEGACY_VENDOR_STATUS: VendorCatalogStatus = { confirmed: true, overlays: {} };

let state: CatalogRefreshState = {
  pending: false,
  blocked: false,
  phase: "idle",
  epoch: 0,
  vendorStatus: LEGACY_VENDOR_STATUS,
};

/**
 * Connection generation and request sequence for vendor-source status publication. Every
 * path (first connect, reconnect, catalog events, active waits) publishes through a token so
 * a late response from an older connection or an older request cannot overwrite current state.
 */
let vendorConnection = -1;
let vendorStatusSeq = 0;
/** The Hub connection generation, independent of catalog refreshes within that connection. */
export function currentCatalogConnection(): number {
  return vendorConnection;
}

const listeners = new Set<() => void>();

const readers = new Map<symbol, CatalogReader>();
function emit() {
  listeners.forEach((listener) => listener());
}

type MergedOptions = {
  ready: (() => Promise<CatalogReadResult | void>)[];
  readers: CatalogReader[];
  allReaders: boolean;
  maxRounds?: number;
  retryDelayMs?: number;
};

/**
 * An action begun by `beginCatalogRefresh` owns its epoch until it is finished/failed. A
 * generic `requestCatalogRefresh` arriving during that action (for example a late 409 from a
 * model switch while a source install is still in flight) merges into it and waits for the
 * action's own Hub-settle and readers instead of superseding it and unlocking on old data.
 */
type ActiveAction = {
  epoch: number;
  promise: Promise<boolean>;
  resolve: (ok: boolean) => void;
  started: boolean;
  options?: MergedOptions;
};

let activeAction: ActiveAction | undefined;

/**
 * The one source write in flight, shared across settings mounts. Its readiness probe is kept
 * even after a failed/timeout refresh so a later generic retry (from chat, a picker…) still
 * waits for the Hub's own account/model re-read before unlocking submissions.
 */
let sourceAction: { key: string; epoch: number } | undefined;
let sourceReadyProbe: (() => Promise<CatalogReadResult | void>) | undefined;
let sourceReadyRequired = false;

function mergeOptions(current: MergedOptions | undefined, options: CatalogRefreshOptions): MergedOptions {
  const next: MergedOptions = current
    ? { ready: [...current.ready], readers: [...current.readers], allReaders: current.allReaders,
        ...(current.maxRounds !== undefined ? { maxRounds: current.maxRounds } : {}),
        ...(current.retryDelayMs !== undefined ? { retryDelayMs: current.retryDelayMs } : {}) }
    : { ready: [], readers: [], allReaders: false };
  if (options.ready) next.ready.push(options.ready);
  if (sourceReadyRequired && sourceReadyProbe && !next.ready.includes(sourceReadyProbe)) {
    next.ready.push(sourceReadyProbe);
  }
  if (options.readers === undefined) next.allReaders = true;
  else next.readers.push(...options.readers);
  if (options.maxRounds !== undefined) next.maxRounds = options.maxRounds;
  if (options.retryDelayMs !== undefined) next.retryDelayMs = options.retryDelayMs;
  return next;
}

function settleAction(epoch: number, ok: boolean) {
  if (activeAction?.epoch !== epoch) return;
  const action = activeAction;
  activeAction = undefined;
  action.resolve(ok);
}

function sameVendorStatus(a: VendorCatalogStatus, b: VendorCatalogStatus): boolean {
  if (a.confirmed !== b.confirmed || a.error !== b.error) return false;
  const aKeys = Object.keys(a.overlays);
  const bKeys = Object.keys(b.overlays);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => {
    const left = a.overlays[key];
    const right = b.overlays[key];
    return !!right && left.refresh === right.refresh && left.revision === right.revision && left.error === right.error;
  });
}

function blockedFor(
  pending: boolean,
  phase: CatalogRefreshPhase,
  vendorStatus: VendorCatalogStatus,
): boolean {
  return pending || phase === "failed" || !vendorStatus.confirmed;
}

function publish(next: CatalogRefreshState) {
  if (
    next.pending === state.pending &&
    next.blocked === state.blocked &&
    next.phase === state.phase &&
    next.error === state.error &&
    next.epoch === state.epoch &&
    next.sourceKey === state.sourceKey &&
    sameVendorStatus(next.vendorStatus, state.vendorStatus)
  ) {
    return;
  }
  state = next;
  emit();
}

export function currentCatalogRefresh(): CatalogRefreshState {
  return state;
}

export function subscribeCatalogRefresh(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Registers a data source that pickers read; the coordinator awaits every registered reader. */
export function registerCatalogReader(reader: CatalogReader): () => void {
  const token = Symbol(reader.name);
  readers.set(token, reader);
  return () => {
    readers.delete(token);
  };
}

function startEpoch(sourceKey?: string): number {
  const epoch = state.epoch + 1;
  if (activeAction) {
    const previous = activeAction;
    activeAction = undefined;
    previous.resolve(false);
  }
  let resolve!: (ok: boolean) => void;
  const promise = new Promise<boolean>((done) => {
    resolve = done;
  });
  activeAction = { epoch, promise, resolve, started: false };
  state = {
    pending: true,
    blocked: true,
    phase: "refreshing",
    epoch,
    vendorStatus: state.vendorStatus,
    ...(sourceKey ? { sourceKey } : {}),
  };
  emit();
  return epoch;
}

/** Starts an action that changes the model catalog; only the latest epoch can finish it. */
export function beginCatalogRefresh(): number {
  return startEpoch();
}

/**
 * Acquires the shared vendor-source write mutex and starts its locked epoch. Returns
 * `undefined` (without touching the active action) when another source write is still in
 * flight, even if it was begun by a settings page mount that has since gone away.
 */
export function beginCatalogSourceAction(
  key: string,
  ready?: () => Promise<CatalogReadResult | void>,
): number | undefined {
  if (sourceAction) return undefined;
  const epoch = startEpoch(key);
  sourceAction = { key, epoch };
  if (ready) sourceReadyProbe = ready;
  sourceReadyRequired = true;
  return epoch;
}

const sourceFinishedListeners = new Set<() => void>();

/**
 * Subscribes to the end of any shared vendor-source write. A settings page mounted while a
 * write was in flight uses this to re-read its candidates after the write completes, even
 * when the write's own page mount has gone away and no catalog event was broadcast.
 */
export function subscribeCatalogSourceFinished(listener: () => void): () => void {
  sourceFinishedListeners.add(listener);
  return () => {
    sourceFinishedListeners.delete(listener);
  };
}

/** Releases the shared source-action mutex once the action's own refresh/reload is done. */
export function endCatalogSourceAction(epoch: number): void {
  if (sourceAction?.epoch !== epoch) return;
  sourceAction = undefined;
  if (state.sourceKey) {
    const { sourceKey: _done, ...rest } = state;
    publish(rest);
  }
  for (const listener of [...sourceFinishedListeners]) {
    try {
      listener();
    } catch {
      // A page's own reload failure is shown by that page; it cannot block other listeners.
    }
  }
}

export function currentCatalogSourceAction(): string | undefined {
  return sourceAction?.key;
}

/** Explicitly marks the current epoch as succeeded; older epochs are ignored. */
export function finishCatalogRefresh(epoch: number): void {
  if (epoch !== state.epoch) return;
  publish({
    pending: false,
    blocked: blockedFor(false, "idle", state.vendorStatus),
    phase: "idle",
    epoch: state.epoch,
    vendorStatus: state.vendorStatus,
    ...(state.sourceKey ? { sourceKey: state.sourceKey } : {}),
  });
  settleAction(epoch, true);
}

export function failCatalogRefresh(epoch: number, error: string): void {
  if (epoch !== state.epoch) return;
  publish({
    pending: false,
    blocked: true,
    phase: "failed",
    error,
    epoch: state.epoch,
    vendorStatus: state.vendorStatus,
    ...(state.sourceKey ? { sourceKey: state.sourceKey } : {}),
  });
  settleAction(epoch, false);
}

export function catalogRefreshPending(): boolean {
  return state.pending;
}

/** Why submission must wait, or undefined when the catalog is settled. */
export function catalogRefreshBlockReason(value: CatalogRefreshState = state): string | undefined {
  if (value.phase === "refreshing") return "模型目录刷新中，请稍候…";
  if (value.phase === "failed") {
    return `模型目录刷新失败${value.error ? `：${value.error}` : ""}，请重试刷新。`;
  }
  if (!value.vendorStatus.confirmed) {
    if (value.vendorStatus.error) {
      return `厂商模型状态读取失败：${value.vendorStatus.error}，请重试刷新。`;
    }
    return "正在确认厂商模型状态，请稍候…";
  }
  return undefined;
}

function vendorOverlayFor(
  plugin: string | undefined,
  revision?: string,
  value: CatalogRefreshState = state,
): VendorOverlayStatus | undefined {
  if (!plugin) return undefined;
  const overlay = value.vendorStatus.overlays[plugin];
  if (!overlay) return undefined;
  if (overlay.revision && revision && overlay.revision !== revision) return undefined;
  return overlay;
}

/** The failed background re-read for one vendor, if it still belongs to this generation. */
export function vendorCatalogFailure(
  plugin: string | undefined,
  revision?: string,
  value: CatalogRefreshState = state,
): VendorCatalogFailure | undefined {
  const overlay = vendorOverlayFor(plugin, revision, value);
  if (!overlay || overlay.refresh !== "failed") return undefined;
  return {
    ...(overlay.revision ? { revision: overlay.revision } : {}),
    ...(overlay.error ? { error: overlay.error } : {}),
  };
}

/** Why this vendor cannot take a new model selection, while other vendors stay usable. */
export function vendorCatalogBlockReason(
  plugin: string | undefined,
  revision?: string,
  value: CatalogRefreshState = state,
): string | undefined {
  const overlay = vendorOverlayFor(plugin, revision, value);
  if (!overlay) return undefined;
  if (overlay.refresh === "pending") {
    return `厂商「${plugin}」的账号模型重读尚未完成，请稍候…`;
  }
  if (overlay.refresh === "failed") {
    return `厂商「${plugin}」的账号模型重读失败${overlay.error ? `：${overlay.error}` : ""}，请重新同步官方源后再试。`;
  }
  return undefined;
}

/** Global refresh lock, or this vendor's own failed re-read. */
export function catalogSelectionBlockReason(
  plugin: string | undefined,
  revision?: string,
  value: CatalogRefreshState = state,
): string | undefined {
  return catalogRefreshBlockReason(value) ?? vendorCatalogBlockReason(plugin, revision, value);
}

export type VendorStatusToken = { connection: number; seq: number };

export type VendorStatusReadResult =
  | { kind: "snapshot"; snapshot: VendorSourcesRefreshSnapshot }
  | { kind: "legacy" }
  | { kind: "error"; error: string };

function hasOverlayField(
  snapshot: VendorSourcesRefreshSnapshot | null | undefined,
): snapshot is VendorSourcesRefreshSnapshot & { model_overlays_v1: OverlayRefreshSnapshot[] } {
  return !!snapshot && typeof snapshot === "object" &&
    Object.prototype.hasOwnProperty.call(snapshot, "model_overlays_v1") &&
    Array.isArray((snapshot as VendorSourcesRefreshSnapshot).model_overlays_v1);
}

function statusFromSnapshot(snapshot: VendorSourcesRefreshSnapshot): VendorCatalogStatus {
  const overlays: Record<string, VendorOverlayStatus> = {};
  for (const overlay of snapshot.model_overlays_v1 ?? []) {
    const revision = overlay.status?.revision;
    overlays[overlay.name] = {
      refresh: overlay.refresh,
      ...(revision ? { revision } : {}),
      ...(overlay.refresh_error ? { error: overlay.refresh_error } : {}),
    };
  }
  return { confirmed: true, overlays };
}

/** Classifies a raw `/vendor-sources` response; a missing field is an old Hub (legacy). */
export function vendorStatusResultFromSnapshot(snapshot: VendorSourcesRefreshSnapshot): VendorStatusReadResult {
  return hasOverlayField(snapshot) ? { kind: "snapshot", snapshot } : { kind: "legacy" };
}

/**
 * Starts a new connection generation. Until a read for this connection succeeds, new
 * selections wait; a late read from the previous connection is discarded by its token.
 */
export function beginVendorCatalogConnection(connection: number): void {
  vendorConnection = connection;
  vendorStatusSeq++;
  const vendorStatus: VendorCatalogStatus = { confirmed: false, overlays: {} };
  publish({
    ...state,
    vendorStatus,
    blocked: blockedFor(state.pending, state.phase, vendorStatus),
  });
}

/** Captures the current connection and request sequence for one `/vendor-sources` read. */
export function beginVendorStatusRead(): VendorStatusToken {
  return { connection: vendorConnection, seq: ++vendorStatusSeq };
}

/** True while this read still belongs to the current connection and latest request. */
export function isCurrentVendorStatusToken(token: VendorStatusToken): boolean {
  return token.connection === vendorConnection && token.seq === vendorStatusSeq;
}

/** Publishes one guarded status read; stale connections/sequences are ignored. */
export function publishVendorStatus(token: VendorStatusToken, result: VendorStatusReadResult): boolean {
  if (!isCurrentVendorStatusToken(token)) return false;
  const vendorStatus: VendorCatalogStatus =
    result.kind === "legacy" || (result.kind === "snapshot" && !hasOverlayField(result.snapshot))
      ? { confirmed: true, overlays: {} }
      : result.kind === "error"
        ? { ...state.vendorStatus, confirmed: false, error: result.error }
        : statusFromSnapshot(result.snapshot);
  publish({
    ...state,
    vendorStatus,
    blocked: blockedFor(state.pending, state.phase, vendorStatus),
  });
  return true;
}

/**
 * Applies the source-status snapshot directly (used by tests and synchronous callers):
 * failed/pending overlays are recorded per vendor and generation; ready clears that vendor
 * (same-generation failed→ready recovers); an old Hub without the field (or a missing
 * endpoint, passed as `null`) is confirmed legacy with no overlays. `undefined` is an
 * unreadable status: it keeps the known overlays but marks the connection unconfirmed with
 * the failure reason, rather than erasing a temporary error as if it were an old Hub.
 */
export function applyVendorCatalogStatus(snapshot: VendorSourcesRefreshSnapshot | null | undefined): void {
  const vendorStatus: VendorCatalogStatus =
    snapshot === undefined
      ? { ...state.vendorStatus, confirmed: false, error: state.vendorStatus.error ?? "无法读取厂商模型状态" }
      : snapshot === null || !hasOverlayField(snapshot)
        ? { confirmed: true, overlays: {} }
        : statusFromSnapshot(snapshot);
  publish({
    ...state,
    vendorStatus,
    blocked: blockedFor(state.pending, state.phase, vendorStatus),
  });
}

export type OverlayWaitOptions = {
  attempts?: number;
  delayMs?: number;
};

/**
 * Waits until no model-overlay account re-read is pending. Failed overlays are recorded per
 * vendor and generation but do not fail the whole refresh: plugins and accounts still reload
 * and other vendors stay usable. A failed HTTP read or timeout still fails globally.
 */
export async function waitForOverlayRefresh(
  fetchSources: () => Promise<VendorSourcesRefreshSnapshot>,
  options: OverlayWaitOptions = {},
): Promise<CatalogReadResult> {
  const attempts = options.attempts ?? 120;
  const delayMs = options.delayMs ?? 250;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const token = beginVendorStatusRead();
    let current: VendorSourcesRefreshSnapshot;
    try {
      current = await fetchSources();
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      const applied = publishVendorStatus(token, { kind: "error", error });
      if (!applied) {
        if (token.connection !== vendorConnection) return { ok: false, aborted: true };
        if (attempt < attempts - 1) {
          await delay(delayMs);
          continue;
        }
      }
      return { ok: false, error };
    }
    const applied = publishVendorStatus(token, vendorStatusResultFromSnapshot(current));
    if (!applied) {
      // A newer request or another connection superseded this read; wait for the next attempt
      // (or abort when the connection itself changed).
      if (token.connection !== vendorConnection) return { ok: false, aborted: true };
    } else {
      const overlays = current.model_overlays_v1 ?? [];
      if (!overlays.some((overlay) => overlay.refresh === "pending")) return { ok: true };
    }
    if (attempt < attempts - 1) await delay(delayMs);
  }
  return { ok: false, error: "等待账号模型重读超时" };
}

/**
 * Retries a failed source refresh with one real manual sync (never a GET-only loop and never
 * an automatic retry loop), then waits for the Hub's background re-read and reloads readers.
 */
export async function retryVendorCatalogSync(
  sync: () => Promise<unknown>,
  wait: () => Promise<CatalogReadResult>,
  options: { sourceKey?: string } = {},
): Promise<CatalogReadResult> {
  const token = beginCatalogSourceAction(options.sourceKey ?? "sync:official", wait);
  if (token === undefined) return { ok: false, error: "已有厂商源操作进行中，请稍候…" };
  let syncError: string | undefined;
  try {
    try {
      await sync();
    } catch (err) {
      syncError = err instanceof Error ? err.message : String(err);
    }
    const ok = await runCatalogRefresh(token, { ready: wait });
    if (syncError) return { ok: false, error: syncError };
    return ok ? { ok: true } : { ok: false, error: currentCatalogRefresh().error };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (token === state.epoch && state.phase === "refreshing") failCatalogRefresh(token, message);
    return { ok: false, error: message };
  } finally {
    endCatalogSourceAction(token);
  }
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function outcomeOf(value: CatalogReadResult | void): CatalogReadResult {
  if (!value) return { ok: true };
  return value;
}

async function readRound(list: readonly CatalogReader[]): Promise<{
  failed?: string;
  aborted: boolean;
  stale: boolean;
}> {
  const results = await Promise.all(
    list.map(async (reader) => {
      try {
        return { reader, result: outcomeOf(await reader.reload()) };
      } catch (err) {
        return { reader, result: { ok: false, error: err instanceof Error ? err.message : String(err) } };
      }
    }),
  );
  const failed = results.find(({ result }) => !result.ok && !result.aborted);
  if (failed) {
    return {
      aborted: false,
      stale: false,
      failed: `${failed.reader.name}：${failed.result.error ?? "读取失败"}`,
    };
  }
  const aborted = results.some(({ result }) => result.aborted);
  if (aborted) return { aborted: true, stale: false };
  const staleReaders = list.filter((reader) => reader.stale?.());
  return { aborted: false, stale: staleReaders.length > 0 };
}

/**
 * Re-reads every actual picker reader for `epoch`. If a read fails, or plugin/account revisions
 * still disagree, it retries explicitly; the failure is published with its reason only after the
 * last round. Another epoch starting meanwhile supersedes this run without releasing its lock.
 */
export async function runCatalogRefresh(
  epoch: number,
  options: CatalogRefreshOptions = {},
): Promise<boolean> {
  if (epoch !== state.epoch) return false;
  const active = activeAction?.epoch === epoch ? activeAction : undefined;
  if (active && sourceAction?.epoch === epoch && options.ready) {
    // Remember the source readiness probe in the shared coordinator even when the caller
    // supplied it only to this run, so a later generic retry reuses the same check.
    sourceReadyProbe = options.ready;
    sourceReadyRequired = true;
  }
  const merged = mergeOptions(active?.options, options);
  if (active) {
    active.options = merged;
    active.started = true;
  }
  const maxRounds = Math.max(0, merged.maxRounds ?? 4);
  const retryDelay = merged.retryDelayMs ?? 200;
  try {
    let readyAborted = false;
    for (const ready of merged.ready) {
      const result = outcomeOf(await ready());
      if (epoch !== state.epoch) return false;
      if (!result.ok && !result.aborted) {
        failCatalogRefresh(epoch, result.error ?? "账号模型重读失败");
        return false;
      }
      if (result.aborted) readyAborted = true;
    }
    // The Hub's own account/model refresh has settled for this generation; only a real
    // failure keeps the shared source readiness check required for the next retry.
    if (!readyAborted && sourceReadyRequired && sourceReadyProbe && merged.ready.includes(sourceReadyProbe)) {
      sourceReadyRequired = false;
    }
    const list = merged.allReaders
      ? [...new Set([...readers.values(), ...merged.readers])]
      : merged.readers;
    let lastError: string | undefined;
    for (let round = 0; round <= maxRounds; round++) {
      if (epoch !== state.epoch) return false;
      const outcome = await readRound(list);
      if (epoch !== state.epoch) return false;
      if (outcome.failed) {
        lastError = outcome.failed;
      } else if (!outcome.aborted && !outcome.stale) {
        finishCatalogRefresh(epoch);
        return true;
      } else if (outcome.stale) {
        lastError = "插件与账号模型目录版本仍不一致";
      } else {
        lastError = "模型目录读取被更新的请求取代";
      }
      if (round < maxRounds) await delay(retryDelay);
    }
    failCatalogRefresh(epoch, lastError ?? "模型目录读取未完成");
    return false;
  } catch (err) {
    if (epoch === state.epoch) failCatalogRefresh(epoch, err instanceof Error ? err.message : String(err));
    return false;
  }
}

/** Starts a locked refresh of the actual picker readers. A later call supersedes an older one. */
export function requestCatalogRefresh(options: CatalogRefreshOptions = {}): Promise<boolean> {
  const active = activeAction;
  if (active) {
    // Merge into the in-flight action so a late 409/conflict read cannot release the source
    // write's lock early. If the action already started, its reader set is fixed; any options
    // from this caller run after it settles.
    active.options = mergeOptions(active.options, options);
    const hasOptions =
      !!options.ready ||
      options.readers !== undefined ||
      options.maxRounds !== undefined ||
      options.retryDelayMs !== undefined;
    if (!active.started || !hasOptions) return active.promise;
    return active.promise.then((ok) => {
      if (!ok) return false;
      const epoch = beginCatalogRefresh();
      return runCatalogRefresh(epoch, options);
    });
  }
  const epoch = beginCatalogRefresh();
  return runCatalogRefresh(epoch, options);
}

/** Asks every subscriber to re-read (kept for callers that only need an invalidation signal). */
export function requestCatalogInvalidation(): void {
  emit();
}

/** Legacy invalidation listeners; the coordinated refresh awaits registered readers instead. */
export function onCatalogRefresh(listener: () => void): () => void {
  return subscribeCatalogRefresh(listener);
}

export function useCatalogRefresh(): CatalogRefreshState {
  return useSyncExternalStore(subscribeCatalogRefresh, currentCatalogRefresh);
}

/** Test seam: removes all registered readers and returns the store to idle. */
export function resetCatalogRefreshForTest(): void {
  readers.clear();
  if (activeAction) {
    const previous = activeAction;
    activeAction = undefined;
    previous.resolve(false);
  }
  sourceAction = undefined;
  sourceReadyProbe = undefined;
  sourceReadyRequired = false;
  sourceFinishedListeners.clear();
  vendorConnection = -1;
  vendorStatusSeq = 0;
  state = { pending: false, blocked: false, phase: "idle", epoch: 0, vendorStatus: LEGACY_VENDOR_STATUS };
  emit();
}
