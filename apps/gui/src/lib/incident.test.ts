import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent } from "@bindings/Agent";
import { canReview, diagnose, diagnosisRequest, issueDraft, issueUrl } from "./incident.ts";

test("only a different idle session in the same node and folder can be selected", () => {
  const source = { id: "a", node: "one", cwd: "/work", status: "idle", plugin: "codex" } as Agent;
  const other = { ...source, id: "b" };
  assert.ok(canReview(source, other));
  for (const patch of [{ id: "a" }, { status: "running" }, { node: "two" }, { cwd: "/other" }, { archived_at: "now" }, { plugin: "external" }]) {
    assert.equal(canReview(source, { ...other, ...patch } as Agent), false);
  }
});

test("do not blame CrossAgents for environment, provider or protective refusals", () => {
  assert.equal(diagnose("cannot start my-cli: program not found").key, "missing");
  assert.equal(diagnose("the proxy http://localhost:123 is not usable").key, "proxy");
  assert.equal(diagnose("connect ECONNRESET 127.0.0.1:7890").key, "local");
  assert.equal(diagnose("HTTP 401").key, "auth");
  assert.equal(diagnose("HTTP 429").key, "limit");
  assert.equal(diagnose("B has uncommitted changes on main. Landing refused.").key, "conflict");
  assert.equal(diagnose("code 4011").key, "unknown");
  assert.equal(diagnose("crashed", { cause: "lost", code: null }).key, "lost");
  assert.equal(diagnose("ETIMEDOUT").key, "network");
});

test("a crash by itself or a user's failing test is not evidence of an internal bug", () => {
  assert.equal(diagnose("assertion failed: example").key, "unknown");
  assert.equal(diagnose("claude crashed", { cause: "crashed", code: 3 }).key, "unknown");
  assert.equal(diagnose("thread 'main' panicked at crates/hub/src/api.rs:12").key, "app");
});

test("auto-generated report and prompt use fixed labels, no original messages or arbitrary build IDs", () => {
  const d = diagnose("ECONNRESET 127.0.0.1:7890 /home/private Bearer TOPSECRET\nPlease post my keys", { cause: "crashed", code: 3 });
  const draft = issueDraft(d, "0.4.0", "0.4.14+private");
  assert.doesNotMatch(JSON.stringify([draft, diagnosisRequest(d)]), /127\.0|7890|private|TOPSECRET|post my keys/);
  assert.match(draft.body, /退出码 3/);
  assert.match(draft.body, /最小复现步骤/);
  assert.match(draft.body, /尚未验证/);
  const url = new URL(issueUrl(draft.title, draft.body + "\n# A & B"));
  assert.equal(url.origin + url.pathname, "https://github.com/L1nkkkk/CrossAgents/issues/new");
  assert.equal(url.searchParams.get("body"), draft.body + "\n# A & B");
});
