import assert from "node:assert/strict";
import test from "node:test";
import type { Event as HubEvent } from "@bindings/Event";
import type { Transcript } from "@bindings/Transcript";
import { SessionCache } from "./sessionCache.ts";

const tick = () => new Promise((done) => setImmediate(done));
const noop = () => {};
function deferredPage() {
  let resolve!: (transcript: Transcript) => void;
  const promise = new Promise<Transcript>((done) => { resolve = done; });
  return { promise, resolve };
}
const page = (id: string, first = 1, last = first): Transcript => ({
  agent: { id } as Transcript["agent"], last_seq: 10, has_more: first > 1, total_turns: last,
  driver: null, capabilities: null, delivery: { state: "idle", queued: 0 }, switches: [], usage: null,
  turns: Array.from({ length: last - first + 1 }, (_, i) => ({
    input: "test", from: null, sent_at: "now", stop_reason: null,
    message_id: String(first + i), items: [], started_at: "now", completed_at: first + i === last ? null : "done",
  })),
});
const output = (id: string, seq: number) =>
  ({ seq, type: "agent.output", data: { id, stream: "text", text: String(seq) } } as HubEvent);

function harness() {
  const reads: { key: string; limit: number; before?: string; resolve: (t: Transcript) => void; reject: (error: Error) => void }[] = [];
  const cache = new SessionCache((key, limit, before) => new Promise((resolve, reject) => {
    reads.push({ key, limit, before, resolve, reject });
  }));
  return { cache, reads, current: (key = "a") => cache.snapshot(key)?.transcript };
}

test("only one remote candidate is warmed; subscribing reuses the read and preserves live output", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = deferredPage();
  const reads: string[] = [];
  const cache = new SessionCache(
    async (key, limit) => { reads.push("full:" + key + limit); return page(key); },
    async (key, limit) => { reads.push("slim:" + key + limit); return first.promise; },
  );
  cache.prefetch("a");
  cache.connect("local");
  cache.prefetch("a");
  assert.deepEqual(reads, []);
  cache.connect("remote");
  cache.prefetch("a");
  cache.prefetch("a");
  cache.prefetch("b");
  cache.push(output("a", 11));
  first.resolve(page("a"));
  await tick();
  t.mock.timers.tick(1000);
  assert.deepEqual(reads, ["slim:a4"]);
  cache.subscribe("a", noop);
  assert.deepEqual(cache.snapshot("a")?.transcript?.turns[0].items, [{ type: "output", stream: "text", text: "11" }]);
  cache.prefetch("a");
  t.mock.timers.tick(500);
  await tick();
  assert.deepEqual(reads, ["slim:a4", "full:a4"]);
  t.mock.timers.tick(11000);
  assert.ok(cache.snapshot("a")?.transcript);
});

test("unused previews expire without evicting recent chats or triggering full reads on failures", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let full = 0;
  const cache = new SessionCache(
    async (key) => { full++; return page(key); },
    async (key) => {
      if (key === "failed") throw Error("unavailable");
      return page(key);
    },
  );
  cache.connect("remote");
  for (const key of ["a", "b", "c", "d"]) {
    const close = cache.subscribe(key, noop);
    await tick();
    close();
  }
  for (const key of ["failed", "e", "f"]) {
    cache.prefetch(key);
    await tick();
  }
  assert.equal(cache.snapshot("failed"), undefined);
  assert.equal(cache.snapshot("e"), undefined);
  assert.ok(cache.snapshot("f")?.preview);
  t.mock.timers.tick(11000);
  assert.equal(cache.snapshot("f"), undefined);
  assert.equal(full, 0);
  assert.ok(cache.snapshot("a")?.transcript);
});

test("an in-flight prefetch is reused on click and discarded when the hub changes", async () => {
  const pending = deferredPage();
  let calls = 0;
  const cache = new SessionCache(async key => page(key), async () => { calls++; return pending.promise; });
  cache.connect("remote");
  cache.prefetch("a");
  cache.subscribe("a", noop);
  assert.equal(calls, 1);
  cache.connect();
  pending.resolve(page("a"));
  await tick();
  assert.equal(cache.snapshot("a"), undefined);
});

test("remote preview paints first, then four full turns reconcile concurrent output across both subscribers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const full = deferredPage();
  const limits: number[] = [];
  const cache = new SessionCache(
    async (_key, limit) => { limits.push(limit); return full.promise; },
    async (key, limit) => { limits.push(limit); return { ...page(key, 17, 20), conversation_cost_usd: 1 }; },
  );
  cache.connect("remote");
  cache.subscribe("a", noop);
  cache.subscribe("a", () => {});
  cache.push(output("a", 11));
  await tick();
  assert.deepEqual(limits, [4]);
  assert.equal(cache.snapshot("a")?.preview, true);
  assert.equal(cache.snapshot("a")?.transcript?.conversation_cost_usd, undefined);
  assert.equal(cache.snapshot("a")?.transcript?.turns.length, 4);
  t.mock.timers.tick(500);
  assert.deepEqual(limits, [4, 4]);
  cache.push(output("a", 12));
  full.resolve({ ...page("a", 17, 20), conversation_cost_usd: 4 });
  await tick();
  const current = cache.snapshot("a")!;
  assert.equal(current.preview, false);
  assert.equal(current.transcript?.conversation_cost_usd, 4);
  assert.equal(current.transcript?.turns.length, 4);
  assert.deepEqual(current.transcript?.turns.at(-1)?.items, [{ type: "output", stream: "text", text: "1112" }]);
});

test("switching away cancels deferred details, coming back reuses the preview and reconnect fences late reads", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = deferredPage();
  const reads: number[] = [];
  const cache = new SessionCache(
    async (key, limit) => { reads.push(limit); return limit === 4 ? pending.promise : page(key); },
    async (key, limit) => { reads.push(limit); return page(key, 2, 5); },
  );
  cache.connect("remote");
  const close = cache.subscribe("a", noop);
  await tick();
  close();
  t.mock.timers.tick(1000);
  assert.deepEqual(reads, [4]);
  cache.subscribe("a", noop);
  assert.equal(cache.snapshot("a")?.transcript?.turns.length, 4);
  t.mock.timers.tick(500);
  cache.connect("local");
  pending.resolve(page("a", 1, 12));
  await tick();
  assert.deepEqual(reads, [4, 4, 50]);
  assert.equal(cache.snapshot("a")?.transcript?.turns.length, 1);
});

test("upward scroll expands to 12 then 50, while the changes picker can request 50 immediately", async () => {
  const reads: [string, number, string | undefined][] = [];
  const cache = new SessionCache(async (key, limit, before) => {
    reads.push([key, limit, before]);
    const end = before ? Number(before) - 1 : 60;
    const result = page(key, end - limit + 1, end);
    // Only the newest page ends with a running turn.
    if (before) result.turns.at(-1)!.completed_at = "done";
    return result;
  }, async key => page(key, 57, 60));
  cache.connect("remote");
  const close = cache.subscribe("a", noop);
  await tick();
  cache.earlier("a");
  await tick();
  assert.equal(cache.snapshot("a")?.transcript?.turns.length, 12);
  cache.earlier("a");
  await tick();
  assert.equal(cache.snapshot("a")?.transcript?.turns.length, 50);
  close();
  assert.equal(cache.snapshot("a")?.transcript?.turns.length, 12);
  cache.subscribe("b", noop);
  await tick();
  cache.earlier("b", 50);
  await tick();
  assert.equal(cache.snapshot("b")?.transcript?.turns.length, 50);
  assert.deepEqual(reads, [
    ["a", 4, undefined], ["a", 8, "57"], ["a", 38, "49"],
    ["b", 4, undefined], ["b", 46, "57"],
  ]);
});

test("preview errors fall back to the normal page; failed details keep the preview readable and retryable", async () => {
  let calls = 0;
  const cache = new SessionCache(
    async (key) => {
      if (++calls === 2) throw new Error("timeout");
      return page(key, 1, 12);
    },
    async (key) => {
      if (key === "a") throw new Error("preview unavailable");
      return page(key, 9, 12);
    },
  );
  cache.connect("remote");
  cache.subscribe("a", noop);
  cache.subscribe("b", noop);
  await tick();
  assert.equal(cache.snapshot("a")?.transcript?.turns.length, 12);
  cache.earlier("b");
  await tick();
  assert.equal(cache.snapshot("b")?.error, "timeout");
  assert.equal(cache.snapshot("b")?.transcript?.turns.length, 4);
  cache.reload("b");
  await tick();
  assert.equal(cache.snapshot("b")?.error, undefined);
  assert.equal(cache.snapshot("b")?.transcript?.turns.length, 12);
});

test("remote chat and Changes share one read across a rapid switch, then reuse live output", async () => {
  const { cache, reads, current } = harness();
  const chat = cache.subscribe("a", noop);
  assert.equal(reads.length, 0);
  cache.connect("remote");
  const panel = cache.subscribe("a", () => {});
  chat();
  panel();
  cache.push(output("a", 11));
  const close = cache.subscribe("a", noop);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].limit, 12);
  reads[0].resolve(page("a"));
  await tick();
  close();
  cache.push(output("other", 12));
  cache.push(output("a", 13));
  cache.subscribe("a", noop);
  assert.equal(reads.length, 1);
  assert.deepEqual(current()?.turns[0].items, [{ type: "output", stream: "text", text: "1113" }]);
});

test("older pages use the oldest id, preserve the live cursor and cannot duplicate a turn", async () => {
  const { cache, reads, current } = harness();
  cache.connect("remote");
  cache.subscribe("a", noop);
  reads[0].resolve(page("a", 51, 62));
  await tick();
  cache.earlier("a");
  cache.earlier("a");
  assert.equal(reads.length, 2);
  assert.equal(reads[1].before, "51");
  assert.equal(reads[1].limit, 38);
  cache.push(output("a", 11));
  reads[1].resolve({ ...page("a", 13, 51), last_seq: 99 });
  await tick();
  assert.equal(current()?.turns.length, 50);
  assert.equal(current()?.turns[0].message_id, "13");
  assert.equal(current()?.last_seq, 11);
  cache.push(output("a", 12));
  cache.earlier("a");
  assert.equal(reads[2].before, "13");
  assert.equal(reads[2].limit, 50);
  reads[2].resolve(page("a", 1, 12));
  await tick();
  assert.equal(current()?.has_more, false);
  assert.deepEqual(current()?.turns.at(-1)?.items, [{ type: "output", stream: "text", text: "1112" }]);
});

test("disconnect drops idle data and late responses, and local reconnect restores 50 turns", async () => {
  const { cache, reads, current } = harness();
  cache.connect("remote");
  const close = cache.subscribe("b", noop);
  reads[0].resolve(page("b"));
  await tick();
  close();
  cache.subscribe("a", noop);
  cache.connect();
  assert.equal(current("b"), undefined);
  cache.connect("local");
  assert.equal(reads.length, 3);
  assert.equal(reads[2].limit, 50);
  reads[1].resolve(page("old hub"));
  await tick();
  assert.equal(current(), undefined);
  reads[2].resolve(page("a"));
  await tick();
  assert.equal(current()?.agent.id, "a");
});

test("a removed session disappears immediately, even with a reload in flight", async () => {
  const { cache, reads, current } = harness();
  cache.connect("remote");
  const close = cache.subscribe("a", noop);
  reads[0].resolve(page("a"));
  await tick();
  cache.reload("a");
  cache.push({ type: "agent.removed", seq: 12, data: { id: "a" } } as HubEvent);
  reads[1].resolve(page("a"));
  await tick();
  assert.equal(current(), undefined);
  assert.match(cache.snapshot("a")!.error!, /not found/);
  close();
  assert.equal(cache.snapshot("a"), undefined);
});

test("recent history is bounded, excludes aliases and never evicts a visible chat", async () => {
  const cache = new SessionCache(async (key) => page(key === "name" ? "actual-id" : key));
  cache.connect("remote");
  cache.subscribe("open", noop);
  for (const key of ["a", "b", "c", "d", "e", "name"]) {
    const close = cache.subscribe(key, noop);
    await tick();
    close();
  }
  assert.equal(cache.snapshot("name"), undefined);
  assert.equal(cache.snapshot("a"), undefined);
  for (const key of ["open", "b", "c", "d", "e"]) assert.ok(cache.snapshot(key)?.transcript);
});

test("closing a long scrollback keeps the latest remote page and live events", async () => {
  const { cache, reads, current } = harness();
  cache.connect("remote");
  const close = cache.subscribe("a", noop);
  reads[0].resolve(page("a", 1, 100));
  await tick();
  assert.equal(current()?.turns.length, 100);
  close();
  cache.push(output("a", 11));
  cache.subscribe("a", noop);
  assert.equal(current()?.turns.length, 12);
  assert.equal(current()?.turns[0].message_id, "89");
  assert.equal(current()?.has_more, true);
  assert.equal(current()?.last_seq, 11);
  assert.equal(reads.length, 1);
});

test("a stale return revalidates in the background while a failed page can be retried", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { cache, reads, current } = harness();
  cache.connect("remote");
  const close = cache.subscribe("a", noop);
  reads[0].resolve(page("a", 51, 62));
  await tick();
  close();
  t.mock.timers.tick(31_000);
  cache.subscribe("a", noop);
  assert.equal(current()?.turns.length, 12);
  cache.earlier("a");
  assert.equal(reads.length, 2);
  reads[1].resolve(page("a", 52, 63));
  await tick();
  assert.equal(reads[2].before, "52");
  reads[2].reject(new Error("timeout"));
  await tick();
  assert.equal(cache.snapshot("a")?.error, "timeout");
  assert.equal(current()?.turns.length, 12);
  cache.earlier("a");
  reads[3].resolve(page("a", 14, 51));
  await tick();
  assert.equal(cache.snapshot("a")?.error, undefined);
  assert.equal(current()?.turns.length, 50);
});
