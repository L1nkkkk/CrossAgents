import { test } from "node:test";
import assert from "node:assert/strict";
import { approve, candidates, loadCatalog } from "../src/workPlan.ts";
import { landingProblem } from "../../shared/workLanding.ts";
const run = {
  id: "r",
  node: "pc",
  planner: "lead",
  origin_chat_id: "chat",
  repo: "C:/repo",
  status: "awaiting_approval",
  config: { worker: "a", reviewer: null, policy: { land: "manual", budget: { max_tokens: 100 } } },
  plan: [{ key: "first", title: "first" }],
};
const agents = ["a", "b", "lead", "chat"].map((id) => ({ id, node: "pc" }));
const settings = { parallel: "2", minutes: "60", land: "manual" };
function fixture({ features = ["plan_reviewers"], latest = run } = {}) {
  const writes = [];
  const t = {
    request: async (method, path, body) => {
      if (method === "POST") writes.push({ path, body });
      const data = {
        "/v1/quota": { accounts: [] },
        "/v1/agents": { agents },
        "/v1/info": { features },
        "/v1/runs/r": { run: latest },
        "/v1/plugins?node=pc": { plugins: [{ name: "demo", models: ["m"], efforts: ["high"] }] },
      };
      return { status: 200, body: JSON.stringify(data[path] ?? {}) };
    },
  };
  return { writes, send: (first) => approve(t, run, { first }, settings, new Map(), new AbortController().signal) };
}
test("only eligible sessions on the run node are offered", () => {
  assert.deepEqual(
    candidates(run, [...agents, { id: "remote" }, { id: "old", node: "pc", archived_at: "x" }]).map((a) => a.id),
    ["a", "b"],
  );
});
test("stale plan, unsupported review, unavailable model and self review stop before creating an agent", async () => {
  for (const [input, choice] of [
    [{ latest: { ...run, plan: [] } }, { value: "id:b" }],
    [{ features: [] }, { value: "id:b" }],
    [{}, { value: "new:demo", model: "m", effort: "retired" }],
    [{}, { value: "id:a" }],
  ]) {
    const f = fixture(input);
    await assert.rejects(f.send({ reviewer: choice }));
    assert.deepEqual(f.writes, []);
  }
});
test("existing sessions and explicit default use distinct wire values, preserving unrelated caps", async () => {
  const f = fixture();
  await f.send({ worker: { value: "default" }, reviewer: { value: "id:b", fresh: false } });
  assert.equal(f.writes.length, 1);
  const { body } = f.writes[0];
  assert.equal(body.assignees.first, null);
  assert.deepEqual(body.reviewers.first, { agent: "b", fresh: false });
  assert.deepEqual(body.policy.budget, { max_tokens: 100, max_minutes: 60 });
  assert.equal(body.max_parallel, 2);
});
test("conflict names are separate from the instructions intended for the agent", () => {
  const conflict = landingProblem(
    "repo has uncommitted changes on main. Landing refused. Call run_finish:\na.ts\nb.rs",
    { base_branch: "main", branch: "work" },
  );
  assert.deepEqual(conflict.files, ["a.ts", "b.rs"]);
  assert.ok(!conflict.summary.includes("run_finish"));
});

test("model menu respects scoped login efforts and skips offline, stale, empty and other-node accounts", async () => {
  const group = (id, options = {}) => ({
    node: "pc",
    account: { id, provider: "test" },
    status: { logged_in: true },
    models_known: true,
    models: [{ id: "local", efforts: ["high"] }],
    ...options,
  });
  const t = {
    request: async (method, path) => ({
      status: 200,
      body: JSON.stringify(
        path === "/v1/quota"
          ? {
              accounts: [
                group("good"),
                group("empty", { models: [] }),
                group("offline", { node_online: false }),
                group("stale", { model_revision: "v0" }),
                group("remote", { node: "other" }),
              ],
            }
          : { plugins: [{ name: "test", model_revision: "v1", models: ["aggregate"], efforts: ["low"] }] },
      ),
    }),
  };
  const options = await loadCatalog(t, run, new AbortController().signal);
  assert.deepEqual(
    options.map((o) => o.value),
    ["new:test:good"],
  );
  assert.deepEqual(
    options[0].models.map((m) => [m.id, m.effortLevels]),
    [["local", ["high"]]],
  );
});
