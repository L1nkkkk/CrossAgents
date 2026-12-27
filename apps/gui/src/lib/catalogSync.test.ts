import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  applyVendorCatalogStatus,
  beginCatalogRefresh,
  beginCatalogSourceAction,
  beginVendorCatalogConnection,
  beginVendorStatusRead,
  catalogRefreshBlockReason,
  catalogSelectionBlockReason,
  currentCatalogRefresh,
  currentCatalogSourceAction,
  endCatalogSourceAction,
  finishCatalogRefresh,
  onCatalogRefresh,
  publishVendorStatus,
  registerCatalogReader,
  requestCatalogRefresh,
  resetCatalogRefreshForTest,
  retryVendorCatalogSync,
  runCatalogRefresh,
  subscribeCatalogSourceFinished,
  vendorCatalogBlockReason,
  vendorStatusResultFromSnapshot,
  waitForOverlayRefresh,
  type CatalogReader,
} from "./catalogSync.ts";

beforeEach(() => resetCatalogRefreshForTest());

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test("catalog refresh stays pending until the latest epoch finishes", () => {
  const first = beginCatalogRefresh();
  assert.equal(currentCatalogRefresh().pending, true);
  assert.equal(currentCatalogRefresh().blocked, true);
  const second = beginCatalogRefresh();
  // A late finish from the older action cannot clear the newer pending state.
  finishCatalogRefresh(first);
  assert.equal(currentCatalogRefresh().pending, true);
  finishCatalogRefresh(second);
  assert.equal(currentCatalogRefresh().pending, false);
  assert.equal(currentCatalogRefresh().blocked, false);
});

test("catalog refresh subscribers hear begin, finish and explicit re-reads", async () => {
  let heard = 0;
  const off = onCatalogRefresh(() => {
    heard++;
  });
  const epoch = beginCatalogRefresh();
  finishCatalogRefresh(epoch);
  await requestCatalogRefresh({ readers: [] });
  off();
  await requestCatalogRefresh({ readers: [] });
  assert.ok(heard >= 4);
});

test("submission waits for the picker's own quota reader after the source is ready, even after leaving settings", async () => {
  const sourceReady = deferred<void>();
  const selectorQuota = deferred<void>();
  const order: string[] = [];
  let selectorReads = 0;
  const selector: CatalogReader = {
    name: "quota-selector",
    reload: async () => {
      selectorReads++;
      order.push("selector-read-start");
      await selectorQuota.promise;
      order.push("selector-read-done");
      return { ok: true };
    },
  };
  // A settings page has its own reader; leaving it unregisters only that reader and must not
  // cancel or unlock the in-flight refresh.
  let leaveSettings = () => {};
  const epoch = beginCatalogRefresh();
  const settingsReader = registerCatalogReader({ name: "settings", reload: async () => ({ ok: true }) });
  leaveSettings = settingsReader;
  const run = runCatalogRefresh(epoch, {
    ready: async () => {
      await sourceReady.promise;
      order.push("source-ready");
      return { ok: true };
    },
    readers: [selector],
    retryDelayMs: 0,
  });
  await Promise.resolve();
  assert.equal(selectorReads, 0);
  sourceReady.resolve();
  await new Promise((done) => setImmediate(done));
  // Source is ready, but the picker quota read is still pending: locked and not submittable.
  assert.equal(selectorReads, 1);
  assert.equal(currentCatalogRefresh().pending, true);
  assert.equal(currentCatalogRefresh().blocked, true);
  assert.ok(catalogRefreshBlockReason());
  // Leave the settings page during the write/settle window.
  leaveSettings();
  // A stale/old response arriving now cannot unlock the refresh.
  finishCatalogRefresh(epoch - 1);
  assert.equal(currentCatalogRefresh().blocked, true);
  selectorQuota.resolve();
  assert.equal(await run, true);
  assert.deepEqual(order, ["source-ready", "selector-read-start", "selector-read-done"]);
  assert.equal(currentCatalogRefresh().pending, false);
  assert.equal(currentCatalogRefresh().blocked, false);
  assert.equal(catalogRefreshBlockReason(), undefined);
});

test("a newer epoch stays locked when an older run's late response finishes", async () => {
  const oldRead = deferred<void>();
  const newRead = deferred<void>();
  const first = beginCatalogRefresh();
  const oldRun = runCatalogRefresh(first, {
    readers: [{ name: "old-quota", reload: async () => { await oldRead.promise; return { ok: true }; } }],
    retryDelayMs: 0,
  });
  const second = beginCatalogRefresh();
  const newRun = runCatalogRefresh(second, {
    readers: [{ name: "new-quota", reload: async () => { await newRead.promise; return { ok: true }; } }],
    retryDelayMs: 0,
  });
  oldRead.resolve();
  assert.equal(await oldRun, false);
  // The stale response belongs to the superseded epoch and cannot release the newer lock.
  assert.equal(currentCatalogRefresh().pending, true);
  assert.equal(currentCatalogRefresh().epoch, second);
  newRead.resolve();
  assert.equal(await newRun, true);
  assert.equal(currentCatalogRefresh().pending, false);
});

test("a generic refresh during a source write merges and stays locked until the write, Hub settle and readers finish", async () => {
  const writeDone = deferred<void>();
  const hubReady = deferred<void>();
  const readerDone = deferred<void>();
  const order: string[] = [];
  const genericReader: CatalogReader = {
    name: "switch-quota",
    reload: async () => {
      order.push("reader-start");
      await readerDone.promise;
      order.push("reader-done");
      return { ok: true };
    },
  };
  const epoch = beginCatalogRefresh();
  const write = (async () => {
    await writeDone.promise;
    order.push("write-done");
    return runCatalogRefresh(epoch, {
      ready: async () => {
        order.push("hub-ready-start");
        await hubReady.promise;
        order.push("hub-ready-done");
        return { ok: true };
      },
      retryDelayMs: 0,
    });
  })();
  // A model switch's late 409 asks for a generic re-read while the install POST is delayed.
  const generic = requestCatalogRefresh({ readers: [genericReader], retryDelayMs: 0 });
  let genericResolved = false;
  void generic.then(() => {
    genericResolved = true;
  });
  await new Promise((done) => setImmediate(done));
  // The generic request must not finish or release the lock on the old catalog.
  assert.equal(genericResolved, false);
  assert.equal(currentCatalogRefresh().pending, true);
  assert.equal(currentCatalogRefresh().blocked, true);
  assert.equal(currentCatalogRefresh().epoch, epoch);
  assert.deepEqual(order, []);
  // The install response arrives; its Hub refresh and the actual reader still gate submission.
  writeDone.resolve();
  await new Promise((done) => setImmediate(done));
  assert.equal(genericResolved, false);
  assert.equal(currentCatalogRefresh().pending, true);
  assert.deepEqual(order, ["write-done", "hub-ready-start"]);
  hubReady.resolve();
  await new Promise((done) => setImmediate(done));
  assert.equal(genericResolved, false);
  assert.equal(currentCatalogRefresh().pending, true);
  assert.deepEqual(order, ["write-done", "hub-ready-start", "hub-ready-done", "reader-start"]);
  readerDone.resolve();
  assert.equal(await write, true);
  assert.equal(await generic, true);
  assert.deepEqual(order, [
    "write-done",
    "hub-ready-start",
    "hub-ready-done",
    "reader-start",
    "reader-done",
  ]);
  assert.equal(currentCatalogRefresh().pending, false);
  assert.equal(currentCatalogRefresh().blocked, false);
  assert.equal(catalogRefreshBlockReason(), undefined);
});

test("a failed read shows its reason, blocks submission and recovers only on a successful retry", async () => {
  const error = (message: string): CatalogReader => ({
    name: "quota-selector",
    reload: async () => ({ ok: false, error: message }),
  });
  const failed = await requestCatalogRefresh({
    readers: [error("hub offline")],
    maxRounds: 1,
    retryDelayMs: 0,
  });
  assert.equal(failed, false);
  assert.equal(currentCatalogRefresh().phase, "failed");
  assert.equal(currentCatalogRefresh().pending, false);
  assert.equal(currentCatalogRefresh().blocked, true);
  assert.match(currentCatalogRefresh().error ?? "", /hub offline/);
  assert.match(catalogRefreshBlockReason() ?? "", /hub offline.*重试/);

  // Retry path: the same reader now answers; the lock clears with no error.
  const recovered = await requestCatalogRefresh({
    readers: [{ name: "quota-selector", reload: async () => ({ ok: true }) }],
    retryDelayMs: 0,
  });
  assert.equal(recovered, true);
  assert.equal(currentCatalogRefresh().phase, "idle");
  assert.equal(currentCatalogRefresh().blocked, false);
  assert.equal(currentCatalogRefresh().error, undefined);
});

test("a source-account refresh failure is reported instead of unlocking pickers", async () => {
  const result = await requestCatalogRefresh({
    ready: async () => ({ ok: false, error: "账号模型重读失败：signed out" }),
    readers: [{ name: "quota", reload: async () => ({ ok: true }) }],
    retryDelayMs: 0,
  });
  assert.equal(result, false);
  assert.equal(currentCatalogRefresh().phase, "failed");
  assert.equal(currentCatalogRefresh().blocked, true);
  assert.match(currentCatalogRefresh().error ?? "", /signed out/);
});

test("a plugin/account revision conflict triggers an explicit paired re-read", async () => {
  let reads = 0;
  const reader: CatalogReader = {
    name: "paired-catalog",
    reload: async () => {
      reads++;
      return { ok: true };
    },
    stale: () => reads < 2,
  };
  const run = requestCatalogRefresh({ readers: [reader], retryDelayMs: 0 });
  assert.equal(await run, true);
  assert.equal(reads, 2);
  assert.equal(currentCatalogRefresh().phase, "idle");
});

test("a persistent revision conflict fails visibly with a retry path", async () => {
  const reader: CatalogReader = {
    name: "paired-catalog",
    reload: async () => ({ ok: true }),
    stale: () => true,
  };
  const run = requestCatalogRefresh({ readers: [reader], maxRounds: 2, retryDelayMs: 0 });
  assert.equal(await run, false);
  assert.equal(currentCatalogRefresh().phase, "failed");
  assert.equal(currentCatalogRefresh().blocked, true);
  assert.match(currentCatalogRefresh().error ?? "", /版本/);
  assert.match(catalogRefreshBlockReason() ?? "", /重试/);
});

test("source writes share one mutex across settings mounts until Hub re-read and readers finish", async () => {
  const ready = deferred<void>();
  const readerDone = deferred<void>();
  const order: string[] = [];
  const probe = async () => {
    order.push("probe");
    await ready.promise;
    return { ok: true };
  };
  const install = beginCatalogSourceAction("models-install:codex", probe);
  assert.notEqual(install, undefined);
  assert.equal(currentCatalogRefresh().sourceKey, "models-install:codex");
  assert.equal(currentCatalogSourceAction(), "models-install:codex");
  // Leave settings and open it again during the delayed install POST: a second source write
  // must not replace the active epoch or release its lock.
  assert.equal(beginCatalogSourceAction("sync", probe), undefined);
  assert.equal(currentCatalogRefresh().epoch, install);
  assert.equal(currentCatalogRefresh().blocked, true);
  const run = runCatalogRefresh(install!, {
    ready: probe,
    readers: [{
      name: "quota-selector",
      reload: async () => {
        order.push("reader-start");
        await readerDone.promise;
        order.push("reader-done");
        return { ok: true };
      },
    }],
    retryDelayMs: 0,
  });
  await new Promise((done) => setImmediate(done));
  assert.equal(currentCatalogRefresh().blocked, true);
  ready.resolve();
  await new Promise((done) => setImmediate(done));
  // Hub settled, but the actual picker quota read is still in flight.
  assert.equal(currentCatalogRefresh().blocked, true);
  assert.deepEqual(order, ["probe", "reader-start"]);
  readerDone.resolve();
  assert.equal(await run, true);
  // The write still owns the shared source mutex during the page's final sources.reload.
  assert.equal(currentCatalogRefresh().sourceKey, "models-install:codex");
  assert.equal(beginCatalogSourceAction("sync", probe), undefined);
  endCatalogSourceAction(install!);
  assert.equal(currentCatalogRefresh().sourceKey, undefined);
  assert.equal(currentCatalogSourceAction(), undefined);
  const next = beginCatalogSourceAction("sync", probe);
  assert.notEqual(next, undefined);
  endCatalogSourceAction(next!);
});

test("after a source wait timeout, a generic retry from chat still waits for the source to settle", async () => {
  let sourcePending = true;
  let probeCalls = 0;
  const probe = async () => {
    probeCalls++;
    return sourcePending
      ? { ok: false, error: "等待账号模型重读超时" }
      : { ok: true };
  };
  const timeout = beginCatalogSourceAction("models-install:codex", probe);
  assert.notEqual(timeout, undefined);
  assert.equal(
    await runCatalogRefresh(timeout!, { ready: probe, readers: [], maxRounds: 0, retryDelayMs: 0 }),
    false,
  );
  assert.equal(currentCatalogRefresh().phase, "failed");
  assert.equal(currentCatalogRefresh().blocked, true);
  endCatalogSourceAction(timeout!);
  assert.equal(probeCalls, 1);

  // A chat retry supplies no explicit ready probe, but the coordinator must reuse the
  // source readiness check while the Hub overlay refresh is still pending.
  let readerRan = 0;
  const retry = await requestCatalogRefresh({
    readers: [{ name: "quota", reload: async () => { readerRan++; return { ok: true }; } }],
    maxRounds: 0,
    retryDelayMs: 0,
  });
  assert.equal(retry, false);
  assert.equal(probeCalls, 2);
  assert.equal(readerRan, 0);
  assert.equal(currentCatalogRefresh().phase, "failed");
  assert.equal(currentCatalogRefresh().blocked, true);

  // Once the Hub source settles, the same generic retry clears the lock and stops requiring
  // the source probe on later refreshes.
  sourcePending = false;
  const recovered = await requestCatalogRefresh({
    readers: [{ name: "quota", reload: async () => { readerRan++; return { ok: true }; } }],
    retryDelayMs: 0,
  });
  assert.equal(recovered, true);
  assert.equal(probeCalls, 3);
  assert.equal(readerRan, 1);
  assert.equal(currentCatalogRefresh().phase, "idle");
  assert.equal(currentCatalogRefresh().blocked, false);
  await requestCatalogRefresh({
    readers: [{ name: "quota", reload: async () => { readerRan++; return { ok: true }; } }],
    retryDelayMs: 0,
  });
  assert.equal(probeCalls, 3);
  assert.equal(readerRan, 2);
});

test("a failed vendor re-read is isolated by vendor and generation while other catalogs still reload", async () => {
  let reads = 0;
  const fetchSources = async () => ({
    model_overlays_v1: [
      { name: "codex", refresh: "failed" as const, refresh_error: "signed out", status: { revision: "rev-1" } },
      { name: "claude", refresh: "ready" as const, status: { revision: "rev-2" } },
    ],
  });
  const ok = await requestCatalogRefresh({
    ready: () => waitForOverlayRefresh(fetchSources, { attempts: 2, delayMs: 0 }),
    readers: [{ name: "quota", reload: async () => { reads++; return { ok: true }; } }],
    retryDelayMs: 0,
  });
  // The failed vendor does not fail the global refresh: readers still reload and other vendors
  // can create and review while Codex keeps its own reason.
  assert.equal(ok, true);
  assert.equal(reads, 1);
  assert.equal(currentCatalogRefresh().phase, "idle");
  assert.equal(currentCatalogRefresh().blocked, false);
  assert.match(vendorCatalogBlockReason("codex", "rev-1") ?? "", /signed out/);
  assert.equal(vendorCatalogBlockReason("claude", "rev-2"), undefined);
  // The failure belongs to one generation: a newer revision of the same vendor is not blocked.
  assert.equal(vendorCatalogBlockReason("codex", "rev-2"), undefined);
  assert.match(catalogSelectionBlockReason("codex", "rev-1") ?? "", /signed out/);
  assert.equal(catalogSelectionBlockReason("claude", "rev-2"), undefined);
  // The next settled re-read clears the failure once the vendor is ready.
  await waitForOverlayRefresh(async () => ({
    model_overlays_v1: [{ name: "codex", refresh: "ready", status: { revision: "rev-1" } }],
  }), { attempts: 1, delayMs: 0 });
  assert.equal(vendorCatalogBlockReason("codex", "rev-1"), undefined);
});

test("a pending vendor wait settles into per-vendor failure without failing the refresh", async () => {
  let calls = 0;
  const snapshots = [
    { model_overlays_v1: [{ name: "codex", refresh: "pending" as const, status: { revision: "rev-1" } }] },
    {
      model_overlays_v1: [
        { name: "codex", refresh: "failed" as const, refresh_error: "CLI failed", status: { revision: "rev-1" } },
      ],
    },
  ];
  const result = await waitForOverlayRefresh(
    async () => snapshots[Math.min(calls++, snapshots.length - 1)],
    { attempts: 3, delayMs: 0 },
  );
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 2);
  assert.match(vendorCatalogBlockReason("codex", "rev-1") ?? "", /CLI failed/);
});

test("a pending vendor wait that times out still fails globally with a retry path", async () => {
  const result = await waitForOverlayRefresh(
    async () => ({
      model_overlays_v1: [{ name: "codex", refresh: "pending" as const, status: { revision: "rev-1" } }],
    }),
    { attempts: 2, delayMs: 0 },
  );
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /超时/);
});

test("retrying a failed vendor re-read starts one manual sync and does not loop", async () => {
  let syncs = 0;
  let fetches = 0;
  let refresh: "failed" | "ready" = "failed";
  const fetchSources = async () => {
    fetches++;
    return {
      model_overlays_v1: [{
        name: "codex",
        refresh,
        ...(refresh === "failed" ? { refresh_error: "signed out" } : {}),
        status: { revision: "rev-1" },
      }],
    };
  };
  await waitForOverlayRefresh(fetchSources, { attempts: 1, delayMs: 0 });
  fetches = 0;
  assert.ok(vendorCatalogBlockReason("codex", "rev-1"));
  const stillFailed = await retryVendorCatalogSync(
    async () => { syncs++; },
    () => waitForOverlayRefresh(fetchSources, { attempts: 3, delayMs: 0 }),
    { sourceKey: "sync:official" },
  );
  assert.equal(stillFailed.ok, true);
  assert.equal(syncs, 1);
  assert.equal(fetches, 1);
  assert.match(vendorCatalogBlockReason("codex", "rev-1") ?? "", /signed out/);
  // No automatic retry loop: a second sync happens only when the person clicks retry again.
  assert.equal(syncs, 1);
  refresh = "ready";
  const recovered = await retryVendorCatalogSync(
    async () => { syncs++; },
    () => waitForOverlayRefresh(fetchSources, { attempts: 3, delayMs: 0 }),
    { sourceKey: "sync:official" },
  );
  assert.equal(recovered.ok, true);
  assert.equal(syncs, 2);
  assert.equal(vendorCatalogBlockReason("codex", "rev-1"), undefined);
  assert.equal(currentCatalogRefresh().phase, "idle");
});

test("the shared connection source read isolates vendors, recovers failed→ready and drops old-Hub fields", () => {
  applyVendorCatalogStatus({
    model_overlays_v1: [
      { name: "codex", refresh: "failed", refresh_error: "signed out", status: { revision: "rev-1" } },
      { name: "claude", refresh: "ready", status: { revision: "rev-1" } },
    ],
  });
  assert.match(vendorCatalogBlockReason("codex", "rev-1") ?? "", /signed out/);
  assert.equal(vendorCatalogBlockReason("claude", "rev-1"), undefined);
  // Same generation failed → ready clears the vendor failure without needing a revision bump.
  applyVendorCatalogStatus({
    model_overlays_v1: [{ name: "codex", refresh: "ready", status: { revision: "rev-1" } }],
  });
  assert.equal(vendorCatalogBlockReason("codex", "rev-1"), undefined);
  // A read error (undefined) keeps the known failure; a missing endpoint (null) or an old Hub
  // response without model_overlays_v1 clears it and restores the legacy behavior.
  applyVendorCatalogStatus({
    model_overlays_v1: [{ name: "codex", refresh: "failed", refresh_error: "CLI failed", status: { revision: "rev-2" } }],
  });
  applyVendorCatalogStatus(undefined);
  assert.match(vendorCatalogBlockReason("codex", "rev-2") ?? "", /CLI failed/);
  applyVendorCatalogStatus({});
  assert.equal(vendorCatalogBlockReason("codex", "rev-2"), undefined);
  applyVendorCatalogStatus({
    model_overlays_v1: [{ name: "codex", refresh: "failed", refresh_error: "again", status: { revision: "rev-2" } }],
  });
  applyVendorCatalogStatus(null);
  assert.equal(vendorCatalogBlockReason("codex", "rev-2"), undefined);
});

test("a settings page remounted during a source write reloads its candidates when the write ends", async () => {
  let version = "1.0.0";
  let shown: string | undefined;
  const token = beginCatalogSourceAction("sync", async () => ({ ok: true }));
  assert.notEqual(token, undefined);
  // The re-opened settings page's first GET raced the delayed POST and returned old candidates.
  shown = version;
  const off = subscribeCatalogSourceFinished(() => { shown = version; });
  // The write completes and the source now offers the new candidates; no SSE event is sent.
  version = "2.0.0";
  finishCatalogRefresh(token!);
  endCatalogSourceAction(token!);
  off();
  assert.equal(shown, "2.0.0");
  assert.equal(currentCatalogRefresh().sourceKey, undefined);
});

test("a new connection blocks new selections until vendor status is confirmed, then pending/failed/ready isolate vendors", () => {
  // First connection: plugins/quota may arrive before /vendor-sources; new selections wait.
  beginVendorCatalogConnection(1);
  assert.equal(currentCatalogRefresh().vendorStatus.confirmed, false);
  assert.equal(currentCatalogRefresh().blocked, true);
  assert.match(catalogRefreshBlockReason() ?? "", /确认厂商模型状态/);
  assert.match(catalogSelectionBlockReason("codex", "rev-1") ?? "", /确认厂商模型状态/);

  // Delayed source status returns pending for codex: only that vendor's new selections wait.
  const pendingToken = beginVendorStatusRead();
  assert.equal(
    publishVendorStatus(pendingToken, vendorStatusResultFromSnapshot({
      model_overlays_v1: [{ name: "codex", refresh: "pending", status: { revision: "rev-1" } }],
    })),
    true,
  );
  assert.equal(currentCatalogRefresh().vendorStatus.confirmed, true);
  assert.equal(currentCatalogRefresh().blocked, false);
  assert.equal(catalogRefreshBlockReason(), undefined);
  assert.match(vendorCatalogBlockReason("codex", "rev-1") ?? "", /尚未完成/);
  assert.equal(vendorCatalogBlockReason("claude", "rev-1"), undefined);
  assert.match(catalogSelectionBlockReason("codex", "rev-1") ?? "", /尚未完成/);
  assert.equal(catalogSelectionBlockReason("claude", "rev-1"), undefined);

  // Same generation pending → failed keeps the failure reason for codex only.
  const failedToken = beginVendorStatusRead();
  publishVendorStatus(failedToken, vendorStatusResultFromSnapshot({
    model_overlays_v1: [
      { name: "codex", refresh: "failed", refresh_error: "signed out", status: { revision: "rev-1" } },
      { name: "claude", refresh: "ready", status: { revision: "rev-1" } },
    ],
  }));
  assert.match(vendorCatalogBlockReason("codex", "rev-1") ?? "", /signed out/);
  assert.equal(vendorCatalogBlockReason("claude", "rev-1"), undefined);

  // failed → ready clears the same generation's failure and restores selection.
  const readyToken = beginVendorStatusRead();
  publishVendorStatus(readyToken, vendorStatusResultFromSnapshot({
    model_overlays_v1: [{ name: "codex", refresh: "ready", status: { revision: "rev-1" } }],
  }));
  assert.equal(vendorCatalogBlockReason("codex", "rev-1"), undefined);
  assert.equal(catalogSelectionBlockReason("codex", "rev-1"), undefined);
  assert.equal(currentCatalogRefresh().blocked, false);
});

test("vendor status publication discards stale connections and request sequences, and keeps a temporary 500 separate from old Hub", async () => {
  beginVendorCatalogConnection(1);
  const oldConnectionRead = beginVendorStatusRead();
  // Reconnect to another hub: the old connection's late snapshot must not confirm the new one.
  beginVendorCatalogConnection(2);
  assert.equal(currentCatalogRefresh().vendorStatus.confirmed, false);
  assert.equal(
    publishVendorStatus(oldConnectionRead, {
      kind: "snapshot",
      snapshot: { model_overlays_v1: [{ name: "codex", refresh: "ready", status: { revision: "rev-1" } }] },
    }),
    false,
  );
  assert.equal(currentCatalogRefresh().vendorStatus.confirmed, false);
  assert.match(catalogRefreshBlockReason() ?? "", /确认厂商模型状态/);

  // Two reads on the same connection: the older request arriving last is ignored.
  const firstRead = beginVendorStatusRead();
  const secondRead = beginVendorStatusRead();
  assert.equal(
    publishVendorStatus(firstRead, {
      kind: "snapshot",
      snapshot: { model_overlays_v1: [{ name: "codex", refresh: "ready", status: { revision: "rev-1" } }] },
    }),
    false,
  );
  assert.equal(currentCatalogRefresh().vendorStatus.confirmed, false);
  assert.equal(
    publishVendorStatus(secondRead, {
      kind: "snapshot",
      snapshot: { model_overlays_v1: [{ name: "codex", refresh: "pending", status: { revision: "rev-1" } }] },
    }),
    true,
  );
  assert.match(vendorCatalogBlockReason("codex", "rev-1") ?? "", /尚未完成/);
  // A late ready from the older request cannot clear the newer pending state.
  assert.equal(
    publishVendorStatus(firstRead, {
      kind: "snapshot",
      snapshot: { model_overlays_v1: [{ name: "codex", refresh: "ready", status: { revision: "rev-1" } }] },
    }),
    false,
  );
  assert.match(vendorCatalogBlockReason("codex", "rev-1") ?? "", /尚未完成/);

  // A temporary HTTP 500 is an unconfirmed error with its reason, not an old Hub with no field.
  const errorToken = beginVendorStatusRead();
  assert.equal(publishVendorStatus(errorToken, { kind: "error", error: "hub answered 500" }), true);
  assert.equal(currentCatalogRefresh().vendorStatus.confirmed, false);
  assert.equal(currentCatalogRefresh().vendorStatus.error, "hub answered 500");
  assert.equal(currentCatalogRefresh().blocked, true);
  assert.match(catalogRefreshBlockReason() ?? "", /hub answered 500.*重试/);
  // A retry that returns ready recovers and clears the temporary error.
  const recoveredToken = beginVendorStatusRead();
  publishVendorStatus(recoveredToken, vendorStatusResultFromSnapshot({
    model_overlays_v1: [{ name: "codex", refresh: "ready", status: { revision: "rev-1" } }],
  }));
  assert.equal(currentCatalogRefresh().vendorStatus.confirmed, true);
  assert.equal(currentCatalogRefresh().vendorStatus.error, undefined);
  assert.equal(currentCatalogRefresh().blocked, false);

  // Old Hub without the field (or endpoint missing) is legacy/confirmed with no overlays.
  const legacyToken = beginVendorStatusRead();
  assert.equal(publishVendorStatus(legacyToken, vendorStatusResultFromSnapshot({})), true);
  assert.equal(currentCatalogRefresh().vendorStatus.confirmed, true);
  assert.equal(catalogRefreshBlockReason(), undefined);
  applyVendorCatalogStatus(null);
  assert.equal(currentCatalogRefresh().vendorStatus.confirmed, true);
  assert.equal(catalogRefreshBlockReason(), undefined);

  // A wait started on the old connection cannot publish or clear the new connection.
  beginVendorCatalogConnection(3);
  const late = waitForOverlayRefresh(async () => ({
    model_overlays_v1: [{ name: "codex", refresh: "ready", status: { revision: "rev-1" } }],
  }), { attempts: 1, delayMs: 0 });
  beginVendorCatalogConnection(4);
  const result = await late;
  assert.equal(result.aborted, true);
  assert.equal(currentCatalogRefresh().vendorStatus.confirmed, false);
  assert.match(catalogRefreshBlockReason() ?? "", /确认厂商模型状态/);
});

test("a vendor wait that sees pending blocks that vendor until it settles or times out", async () => {
  beginVendorCatalogConnection(1);
  const snapshots = [
    { model_overlays_v1: [{ name: "codex", refresh: "pending" as const, status: { revision: "rev-1" } }] },
    { model_overlays_v1: [{ name: "codex", refresh: "pending" as const, status: { revision: "rev-1" } }] },
  ];
  let calls = 0;
  const result = await waitForOverlayRefresh(
    async () => snapshots[Math.min(calls++, snapshots.length - 1)],
    { attempts: 2, delayMs: 0 },
  );
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /超时/);
  assert.equal(currentCatalogRefresh().vendorStatus.confirmed, true);
  assert.match(vendorCatalogBlockReason("codex", "rev-1") ?? "", /尚未完成/);
  assert.equal(vendorCatalogBlockReason("claude", "rev-1"), undefined);
});
