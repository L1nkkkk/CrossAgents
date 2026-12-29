import assert from "node:assert/strict";
import { test } from "node:test";
import type { AccountQuota } from "@bindings/AccountQuota";
import {
  groupPoolAccounts,
  mergeCandidatesFor,
  pickPrimaryMember,
  singlePoolEntry,
} from "./accountPool.ts";

function makeAccount(overrides: {
  id: string;
  provider?: string;
  label?: string;
  node?: string;
  node_name?: string;
  node_online?: boolean;
  logged_in?: boolean;
  email?: string | null;
  identity?: string;
  used?: number;
  limit_reached?: boolean;
  source?: "live" | "snapshot" | null;
  as_of?: string | null;
  observed_at?: string;
  agents?: string[];
  at_risk?: string;
  egress_block?: string;
  pool_group?: string;
  pool_group_source?: "auto" | "manual";
}): AccountQuota {
  return {
    account: {
      codebuddy_site: null,
      id: overrides.id,
      provider: overrides.provider ?? "codex",
      label: overrides.label ?? `本机 ${overrides.provider ?? "Codex"} 登录`,
      home: `/tmp/${overrides.id}`,
      created_at: "2026-12-01T00:00:00Z",
    },
    status: {
      logged_in: overrides.logged_in ?? true,
      auth_mode: "chatgpt",
      email: overrides.email ?? null,
      identity: overrides.identity,
      plan: "pro",
      subscription_until: null,
      rate_limits:
        overrides.used !== undefined
          ? [
              {
                name: "primary",
                used_percent: overrides.used,
                window_seconds: 18_000,
                resets_at: "2026-12-14T12:00:00Z",
              },
            ]
          : [],
      limit_reached: overrides.limit_reached ?? false,
      credits: null,
      limits: [],
      reset_credits: [],
      source: overrides.source ?? "live",
      as_of: overrides.as_of ?? "2026-12-14T08:00:00Z",
      note: null,
    },
    models: [],
    agents: overrides.agents ?? [],
    at_risk: overrides.at_risk,
    egress_block: overrides.egress_block,
    node: overrides.node ?? "local",
    node_name: overrides.node_name ?? (overrides.node && overrides.node !== "local" ? overrides.node : "Center"),
    node_online: overrides.node_online ?? true,
    observed_at: overrides.observed_at ?? "2026-12-14T08:00:00Z",
    pool_group: overrides.pool_group,
    pool_group_source: overrides.pool_group_source,
  };
}

test("deduplicates same pool_group across nodes into one logical account and picks freshest online snapshot", () => {
  const local = makeAccount({
    id: "codex",
    node: "local",
    node_name: "WinPC",
    used: 20,
    as_of: "2026-12-14T08:00:00Z",
    observed_at: "2026-12-14T08:00:00Z",
    agents: ["coder"],
    pool_group: "auto:codex:v1:abc",
    pool_group_source: "auto",
  });
  const mac = makeAccount({
    id: "codex",
    label: "主力 Pro 号",
    node: "dev-mac",
    node_name: "MacMini",
    used: 45,
    as_of: "2026-12-14T08:04:00Z",
    observed_at: "2026-12-14T08:04:00Z",
    agents: ["mac-bot"],
    pool_group: "auto:codex:v1:abc",
    pool_group_source: "auto",
  });
  const offlineLinux = makeAccount({
    id: "codex",
    node: "dev-linux",
    node_name: "CloudLinux",
    node_online: false,
    used: 95,
    as_of: "2026-12-14T08:05:00Z",
    observed_at: "2026-12-14T08:05:00Z",
    pool_group: "auto:codex:v1:abc",
    pool_group_source: "auto",
  });
  const separate = makeAccount({
    id: "codex-alt",
    label: "备用号",
    node: "dev-mac",
    node_name: "MacMini",
    used: 10,
  });

  const entries = groupPoolAccounts([local, mac, offlineLinux, separate]);
  assert.equal(entries.length, 2);

  const merged = entries[0];
  assert.equal(merged.merged, true);
  assert.equal(merged.groupSource, "auto");
  assert.equal(merged.members.length, 3);
  assert.deepEqual(
    merged.members.map((m) => m.node),
    ["local", "dev-mac", "dev-linux"],
  );
  assert.equal(merged.primary.node, "dev-mac");
  assert.equal(merged.usedPercent, 45);
  assert.equal(merged.displayName, "主力 Pro 号");
  assert.deepEqual(merged.agents, ["coder", "mac-bot"]);
  assert.equal(merged.allOffline, false);
  assert.equal(merged.anyOffline, true);
  assert.equal(merged.onlineCount, 2);
  assert.equal(merged.unavailable, false);
  assert.equal(merged.health, "ok");

  assert.equal(entries[1].merged, false);
  assert.equal(entries[1].displayName, "备用号");
});

test("marks logical account unavailable when all nodes offline, any member at risk, or all online egress-blocked", () => {
  const offA = makeAccount({
    id: "codex",
    node: "dev-a",
    node_online: false,
    used: 10,
    pool_group: "g1",
    pool_group_source: "manual",
  });
  const offB = makeAccount({
    id: "codex",
    node: "dev-b",
    node_online: false,
    used: 10,
    pool_group: "g1",
    pool_group_source: "manual",
  });
  const [allOfflineEntry] = groupPoolAccounts([offA, offB]);
  assert.equal(allOfflineEntry.allOffline, true);
  assert.equal(allOfflineEntry.unavailable, true);

  const healthy = makeAccount({
    id: "codex",
    node: "local",
    used: 10,
    pool_group: "g2",
    pool_group_source: "auto",
  });
  const risked = makeAccount({
    id: "codex",
    node: "dev-mac",
    used: 10,
    at_risk: "verification required",
    pool_group: "g2",
    pool_group_source: "auto",
  });
  const [riskEntry] = groupPoolAccounts([healthy, risked]);
  assert.equal(riskEntry.atRisk, "verification required");
  assert.equal(riskEntry.unavailable, true);
  assert.equal(riskEntry.health, "danger");

  const unblocked = makeAccount({
    id: "codex",
    node: "local",
    used: 20,
    pool_group: "g3",
    pool_group_source: "auto",
  });
  const blocked = makeAccount({
    id: "codex",
    node: "dev-mac",
    used: 20,
    egress_block: "country changed",
    pool_group: "g3",
    pool_group_source: "auto",
  });
  const [partialBlock] = groupPoolAccounts([unblocked, blocked]);
  assert.equal(partialBlock.anyEgressBlocked, true);
  assert.equal(partialBlock.allEgressBlocked, false);
  assert.equal(partialBlock.unavailable, false);
});

test("ranks same-masked-email candidates first for manual merge without crossing providers", () => {
  const a = makeAccount({ id: "codex", node: "local", email: "l***@gmail.com" });
  const b = makeAccount({ id: "codex", node: "dev-mac", email: "l***@gmail.com" });
  const c = makeAccount({ id: "codex-other", node: "dev-win", email: "w***@company.com" });
  const d = makeAccount({ id: "claude", provider: "claude", node: "dev-mac", email: "l***@gmail.com" });

  const entries = groupPoolAccounts([a, c, b, d]);
  const candidates = mergeCandidatesFor(entries[0], entries);
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].target.node, "dev-mac");
  assert.equal(candidates[0].sameMaskedEmail, true);
  assert.equal(candidates[1].target.node, "dev-win");
  assert.equal(candidates[1].sameMaskedEmail, false);
});

test("wraps a standalone node instance cleanly for single-node filtered views", () => {
  const remote = makeAccount({
    id: "agy",
    provider: "antigravity",
    node: "dev-mac",
    used: 80,
    pool_group: "manual:123",
    pool_group_source: "manual",
  });
  const single = singlePoolEntry(remote);
  assert.equal(single.merged, false);
  assert.equal(single.members.length, 1);
  assert.equal(single.health, "warn");
  assert.equal(pickPrimaryMember([remote]), remote);
});
