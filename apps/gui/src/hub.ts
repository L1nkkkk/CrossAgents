// Live updates from `GET /v1/events`. Events trigger a debounced re-fetch of the resource
// they concern (and session views fold their agent's events, see session.ts); REST
// responses stay the source of truth. Unknown event types are ignored.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Event as HubEvent } from "@bindings/Event";
import type { PluginInfo } from "@bindings/PluginInfo";
import { ApiError, api, errorText, getBridge, refuseRequests } from "./api";
import { ResourceCache } from "./lib/resourceCache";
import { SessionCache } from "./lib/sessionCache";
import { catalogEvent } from "./lib/catalogEvents";
import {
  beginVendorCatalogConnection,
  beginVendorStatusRead,
  currentCatalogRefresh,
  publishVendorStatus,
  registerCatalogReader,
  requestCatalogRefresh,
  retryVendorCatalogSync,
  vendorStatusResultFromSnapshot,
  waitForOverlayRefresh,
  type CatalogReadResult,
  type VendorSourcesRefreshSnapshot,
  type VendorStatusReadResult,
} from "./lib/catalogSync";
import { setConnectionScope } from "./lib/connectionScope";

export type { HubEvent };

/** The hub API this GUI speaks: `API_VERSION` in crates/api-types. */
export const API_VERSION = "v2";

/** "connecting", "connected" or "offline: <reason>". */
export type ConnectionStatus = string;

/** The hub speaks another API version: nothing is asked of it or taken from it. */
export type VersionMismatch = { hub: string; gui: string };

const eventListeners = new Set<(event: HubEvent) => void>();
const statusListeners = new Set<() => void>();
let status: ConnectionStatus = "connecting";
let mismatch: VersionMismatch | undefined;
let started = false;
/** What the event stream says, before the hub's version is checked. */
let transport: ConnectionStatus = "connecting";
/** Numbers each check, so one for a stream that has since dropped is ignored. */
let checks = 0;
let connectionEpoch = 0;
let mode: "local" | "remote" = "local";
export const sessions = new SessionCache(
  (key, limit, before) => api.transcript(key, limit, false, before),
  (key, limit) => api.transcript(key, limit, true),
);
onHubEvent((event) => sessions.push(event));

function setStatus(next: ConnectionStatus) {
  const wasConnected = status === "connected";
  status = next;
  if (wasConnected !== (next === "connected")) sessions.connect(next === "connected" ? mode : undefined);
  statusListeners.forEach((l) => l());
}

/**
 * The event stream's own status. "connected" becomes ours only once the hub's API version
 * matches; a hub that speaks another one is refused, never half-used.
 */
function setTransport(next: ConnectionStatus) {
  clearTimeout(pluginRefresh);
  pluginRefresh = undefined;
  clearTimeout(vendorSourcesRefresh);
  vendorSourcesRefresh = undefined;
  // A reconnect may reach a restarted or different hub. Discard old in-flight reads too.
  if (next !== "connected") {
    connectionEpoch++;
    pluginCatalog.reset();
    quotaCatalog.reset();
    vendorSourcesCatalog.reset();
    beginVendorCatalogConnection(connectionEpoch);
  }
  transport = next;
  const mine = ++checks;
  if (next !== "connected") return setStatus(next);
  setStatus("connecting");
  const check = () =>
    api.info().then(
      (info) => {
        if (mine !== checks) return;
        if (info.api === API_VERSION) {
          mismatch = undefined;
          refuseRequests(undefined);
          return setStatus("connected");
        }
        mismatch = { hub: info.api, gui: API_VERSION };
        const reason = `hub API ${info.api}, GUI API ${API_VERSION}: update both to the same version`;
        refuseRequests(reason);
        setStatus(`offline: ${reason}`);
      },
      (err) => {
        if (mine !== checks) return;
        // The stream is up but the hub did not answer: try again while it stays up.
        setStatus(`offline: ${errorText(err)}`);
        setTimeout(() => mine === checks && transport === "connected" && void check(), 2000);
      },
    );
  void check();
}

function dispatch(data: string) {
  if (mismatch) return;
  let event: HubEvent;
  try {
    event = JSON.parse(data);
  } catch {
    return;
  }
  if (!event || typeof event !== "object" || typeof event.type !== "string") return;
  eventListeners.forEach((l) => l(event));
}

/** Opens the event stream once per page load. */
export function startEvents() {
  if (started) return;
  started = true;
  beginVendorCatalogConnection(connectionEpoch);
  // A CLI installed or removed in a terminal has no hub event. Re-read on return
  // to the window; this does not force CLI version or quota probes.
  window.addEventListener("focus", schedulePlugins);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") schedulePlugins();
  });
  const bridge = getBridge();
  if (bridge) {
    let identity: string | undefined;
    let identityUpdates = 0;
    const identify = (state: import("./bridge").ConnectionState) => {
      const next = JSON.stringify([state.mode, state.remote?.deviceId, state.remote?.pairedAt, state.remote?.target]);
      if (identity !== next) {
        identity = next;
        mode = state.mode;
        setConnectionScope(next);
        connectionEpoch++;
        pluginCatalog.reset();
        quotaCatalog.reset();
        vendorSourcesCatalog.reset();
        beginVendorCatalogConnection(connectionEpoch);
        setTransport(transport);
      }
    };
    if (bridge.connection) {
      bridge.connection.onState((next) => { identityUpdates++; identify(next); });
      const before = identityUpdates;
      void bridge.connection.get().then((next) => { if (before === identityUpdates) identify(next); }, () => {});
    }
    // Subscribe before starting the relay so no event is missed.
    bridge.onStatus(setTransport);
    bridge.onEvent(dispatch);
    bridge.startEvents();
  } else {
    void webEvents();
  }
}

/** Reads the SSE stream with `fetch` (EventSource drops named events it does not know). */
async function webEvents() {
  let last: string | undefined;
  for (;;) {
    setTransport("connecting");
    try {
      // First connection: live events only (views load state over REST); reconnects resume.
      const response = await fetch(last ? "/v1/events" : "/v1/events?live=true", {
        headers: last ? { "last-event-id": last, accept: "text/event-stream" } : { accept: "text/event-stream" },
      });
      if (!response.ok || !response.body) throw new Error(`hub answered ${response.status}`);
      setTransport("connected");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value.replace(/\r/g, "");
        let end;
        while ((end = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, end);
          buf = buf.slice(end + 2);
          const data: string[] = [];
          for (const line of block.split("\n")) {
            const i = line.indexOf(":");
            const field = i < 0 ? line : line.slice(0, i);
            const value = i < 0 ? "" : line.slice(i + 1).replace(/^ /, "");
            if (field === "id") last = value;
            else if (field === "data") data.push(value);
          }
          if (data.length) dispatch(data.join("\n"));
        }
      }
      setTransport("offline: event stream ended");
    } catch (err) {
      setTransport(`offline: ${errorText(err)}`);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

export function onHubEvent(listener: (event: HubEvent) => void): () => void {
  eventListeners.add(listener);
  return () => eventListeners.delete(listener);
}

export function useConnectionStatus(): ConnectionStatus {
  return useSyncExternalStore(
    (l) => {
      statusListeners.add(l);
      return () => statusListeners.delete(l);
    },
    () => status,
  );
}

/** Set while the hub speaks another API version than this GUI. */
export function useVersionMismatch(): VersionMismatch | undefined {
  return useSyncExternalStore(
    (l) => {
      statusListeners.add(l);
      return () => statusListeners.delete(l);
    },
    () => mismatch,
  );
}


export type Loaded<T> = { data?: T; error?: string; loading: boolean; reload: () => Promise<CatalogReadResult> };

const pluginCatalog = new ResourceCache(() => api.listPlugins().then((r) => r.plugins));
/** One shared quota/account-models snapshot for every picker and settings page. */
export const quotaCatalog = new ResourceCache(() => api.quota());
type VendorStatusLoad = VendorStatusReadResult | { kind: "skipped" };

/**
 * The shared vendor-source status snapshot read on the first connection, reconnect and model
 * catalog events. Each read carries a connection/request token so a late response from an old
 * connection or older request cannot overwrite the current status. A 404 or a response without
 * `model_overlays_v1` is an old Hub (legacy, no overlays); any other failure is kept as an
 * unconfirmed error instead of being disguised as legacy.
 */
const vendorSourcesCatalog = new ResourceCache<VendorStatusLoad>(async () => {
  if (status !== "connected") return { kind: "skipped" };
  const token = beginVendorStatusRead();
  try {
    const data = await api.vendorSources();
    const result = vendorStatusResultFromSnapshot(data);
    publishVendorStatus(token, result);
    return result;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      const result: VendorStatusReadResult = { kind: "legacy" };
      publishVendorStatus(token, result);
      return result;
    }
    const error = errorText(err);
    const result: VendorStatusReadResult = { kind: "error", error };
    publishVendorStatus(token, result);
    return result;
  }
}, 30_000);

/**
 * Waits until the Hub's async account/model re-read settles for the active model package.
 * Shared by settings and generic catalog retries, independent of any settings page mount.
 * A failed vendor re-read is recorded per vendor/generation instead of failing every vendor.
 * The wait uses the same guarded connection/sequence publisher as the shared read.
 */
export async function waitForSourceRefresh(): Promise<CatalogReadResult> {
  return waitForOverlayRefresh(async (): Promise<VendorSourcesRefreshSnapshot> => {
    try {
      return await api.vendorSources();
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return {};
      throw err;
    }
  });
}

/**
 * Retries a failed vendor account-model refresh with one real manual sync, then waits for the
 * Hub's background re-read and the pickers' reload. The caller never retries automatically.
 */
export function retryVendorCatalog(): Promise<CatalogReadResult> {
  return retryVendorCatalogSync(
    () => api.syncVendorSources("official"),
    waitForSourceRefresh,
    { sourceKey: "sync:official" },
  );
}
let pluginRefresh: ReturnType<typeof setTimeout> | undefined;
let quotaRefresh: ReturnType<typeof setTimeout> | undefined;
let vendorSourcesRefresh: ReturnType<typeof setTimeout> | undefined;
function quotaWindowActive() {
  return typeof document === "undefined" || (document.visibilityState === "visible" && document.hasFocus());
}
function schedulePlugins() {
  if (status !== "connected") return;
  // Coalesce a burst without starving refreshes under a continuous quota event stream.
  if (pluginRefresh !== undefined) return;
  pluginRefresh = setTimeout(() => {
    pluginRefresh = undefined;
    if (status === "connected") void pluginCatalog.refresh();
  }, 250);
}
function scheduleQuota() {
  if (status !== "connected") return;
  if (quotaRefresh !== undefined) return;
  quotaRefresh = setTimeout(() => {
    quotaRefresh = undefined;
    if (status === "connected" && quotaWindowActive()) void quotaCatalog.refresh();
  }, 250);
}
function scheduleVendorSources() {
  if (status !== "connected") return;
  if (vendorSourcesRefresh !== undefined) return;
  vendorSourcesRefresh = setTimeout(() => {
    vendorSourcesRefresh = undefined;
    if (status === "connected") void vendorSourcesCatalog.refresh();
  }, 250);
}
onHubEvent((event) => {
  const change = catalogEvent(event.type);
  if (change) {
    if (change === "reset") pluginCatalog.reset();
    schedulePlugins();
    scheduleVendorSources();
  }
  if (
    event.type.startsWith("account.") ||
    event.type === "plugin.changed" ||
    event.type === "node.changed" ||
    event.type === "device.revoked"
  ) {
    scheduleQuota();
    scheduleVendorSources();
  }
});
// First usable connection has no event burst to debounce. Start immediately; mounts
// join this read, and reconnect/identity resets have already discarded the old list.
statusListeners.add(() => {
  if (status !== "connected") return;
  pluginCatalog.ensure();
  if (quotaWindowActive()) quotaCatalog.ensure();
  // Every usable connection (first connect and reconnects alike) starts a fresh read of the
  // vendor-source terminal state; the cache also discards any older-connection response.
  void vendorSourcesCatalog.refresh();
});
const refreshPlugins = () => status === "connected" ? pluginCatalog.refresh() : Promise.resolve();

function catalogRevisionConflict(): boolean {
  const plugins = pluginCatalog.snapshot().data;
  const accounts = quotaCatalog.snapshot().data?.accounts;
  if (!plugins || !accounts) return false;
  return accounts.some((account) => {
    if (!account.model_revision) return false;
    const plugin = plugins.find((p) => p.name === account.account.provider);
    return !!plugin?.model_revision && plugin.model_revision !== account.model_revision;
  });
}

registerCatalogReader({
  name: "quota",
  reload: async () => {
    if (status !== "connected") return { ok: false, error: "尚未连接 Hub" };
    await quotaCatalog.forceRefresh();
    if (quotaCatalog.snapshot().loading) return { ok: false, aborted: true };
    const error = quotaCatalog.snapshot().error;
    return error ? { ok: false, error } : { ok: true };
  },
  stale: catalogRevisionConflict,
});
registerCatalogReader({
  name: "plugins",
  reload: async () => {
    if (status !== "connected") return { ok: false, error: "尚未连接 Hub" };
    await pluginCatalog.forceRefresh();
    if (pluginCatalog.snapshot().loading) return { ok: false, aborted: true };
    const error = pluginCatalog.snapshot().error;
    return error ? { ok: false, error } : { ok: true };
  },
  stale: catalogRevisionConflict,
});

// Whenever plugin and account revisions disagree after plain event reads, explicitly re-read
// both generations once instead of leaving the picker on stale data.
let reconciling = false;
function reconcileCatalogRevisions() {
  if (reconciling || !catalogRevisionConflict()) return;
  if (currentCatalogRefresh().phase !== "idle") return;
  reconciling = true;
  void requestCatalogRefresh().finally(() => {
    reconciling = false;
  });
}
pluginCatalog.subscribe(reconcileCatalogRevisions);
quotaCatalog.subscribe(reconcileCatalogRevisions);

export type CatalogResourceSnapshots = {
  plugins?: PluginInfo[];
  pluginsError?: string;
  accounts?: import("@bindings/AccountQuota").AccountQuota[];
  quotaError?: string;
};

/** The live plugin/quota snapshots for the current connection, for post-await revalidation. */
export function catalogResourceSnapshots(): CatalogResourceSnapshots {
  const plugins = pluginCatalog.snapshot();
  const quota = quotaCatalog.snapshot();
  return {
    ...(plugins.data !== undefined ? { plugins: plugins.data } : {}),
    ...(plugins.error ? { pluginsError: plugins.error } : {}),
    ...(quota.data?.accounts !== undefined ? { accounts: quota.data.accounts } : {}),
    ...(quota.error ? { quotaError: quota.error } : {}),
  };
}

/** Latest cached `PluginInfo` for `name` when already loaded, for non-hook label/icon helpers. */
export function cachedPlugin(name: string): PluginInfo | undefined {
  return pluginCatalog.snapshot().data?.find((p) => p.name === name);
}

/** A shared model list for every picker; no empty flash when Home is mounted again. */
export function usePlugins() {
  const state = useSyncExternalStore(pluginCatalog.subscribe, pluginCatalog.snapshot);
  useEffect(() => { if (status === "connected") pluginCatalog.ensure(); }, []);
  return { ...state, reload: refreshPlugins };
}

/**
 * Loads a resource, then re-loads it (debounced) whenever `relevant` accepts an event and
 * whenever the event stream (re)connects. Await `reload` after a mutation to let the
 * fresh read settle before re-enabling controls that depend on it.
 */
export function useHubData<T>(
  load: () => Promise<T>,
  deps: unknown[],
  relevant: (event: HubEvent) => boolean,
  canLoad?: () => boolean,
) {
  const [state, setState] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: true });
  const relevantRef = useRef(relevant);
  relevantRef.current = relevant;
  const canLoadRef = useRef(canLoad);
  canLoadRef.current = canLoad;
  // Requests are numbered; a response is applied unless a newer one already was. (Dropping
  // every response but the latest starves the view while events keep arriving.)
  const generation = useRef(0);
  const applied = useRef(0);

  const reload = useCallback(async (): Promise<CatalogReadResult> => {
    if (status !== "connected") return { ok: false, error: "尚未连接 Hub" };
    if (canLoadRef.current?.() === false) return { ok: true };
    const mine = ++generation.current;
    const epoch = connectionEpoch;
    const fresh = () => status === "connected" && epoch === connectionEpoch && mine > applied.current && ((applied.current = mine), true);
    try {
      const data = await load();
      if (fresh()) {
        setState({ data, loading: false });
        return { ok: true };
      }
      return { ok: false, aborted: true };
    } catch (err) {
      const text = errorText(err);
      if (fresh()) {
        setState((s) => ({ data: s.data, error: text, loading: false }));
        return { ok: false, error: text };
      }
      return { ok: false, aborted: true };
    }
  }, deps);

  useEffect(() => {
    // Responses to requests made for the previous `deps` no longer apply.
    applied.current = generation.current;
    setState({ loading: true });
    reload();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(reload, 250);
    };
    const offEvent = onHubEvent((e) => relevantRef.current(e) && schedule());
    let prev = status;
    const onStatus = () => {
      if (status !== "connected") {
        clearTimeout(timer);
        // Even a version recheck without a transport drop invalidates pending reads.
        applied.current = generation.current;
        setState({ loading: true });
      }
      if (status === "connected" && prev !== "connected") schedule();
      prev = status;
    };
    statusListeners.add(onStatus);
    return () => {
      clearTimeout(timer);
      offEvent();
      statusListeners.delete(onStatus);
    };
  }, [reload]);

  return { ...state, reload };
}
