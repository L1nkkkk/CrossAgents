// Cross-node account pool aggregation shared by Sidebar's QuotaPill and Usage's QuotaSection.
// Pure and tested in accountPool.test.ts.

import type { AccountPoolGroupSource } from "@bindings/AccountPoolGroupSource";
import type { AccountQuota } from "@bindings/AccountQuota";
import type { RateWindow } from "@bindings/RateWindow";
import { level, tightest, type Level } from "./quota.ts";

function accountNodeId(account: { node?: string | null }): string {
  const v = account.node?.trim();
  return v && v.toLowerCase() !== "local" && v !== "__centre__" ? v : "";
}

export type AccountHealth = Level | "unknown";

export type PoolAccountEntry = {
  /** Stable React key (`group:<provider>:<pool_group>` or `inst:<node>:<id>`). */
  key: string;
  provider: string;
  /** Concrete node instances in display order (local first, then online, then by node name). */
  members: AccountQuota[];
  /** Most authoritative snapshot among `members` (online, logged in, live, newest). */
  primary: AccountQuota;
  /** True when two or more node instances are merged into this logical account. */
  merged: boolean;
  poolGroup?: string;
  groupSource?: AccountPoolGroupSource;
  /** Best display name for the logical account (prefers custom labels over default templates). */
  displayName: string;
  /** Deduplicated agents bound to any member instance. */
  agents: string[];
  allOffline: boolean;
  anyOffline: boolean;
  onlineCount: number;
  atRisk?: string;
  anyLoggedIn: boolean;
  allEgressBlocked: boolean;
  anyEgressBlocked: boolean;
  egressBlock?: string;
  tightestWindow?: RateWindow;
  usedPercent: number;
  limitReached: boolean;
  /** Whether this logical account is unavailable for scheduling / pool count. */
  unavailable: boolean;
  /** Card / filter health bucket (matches QuotaSection's status filter). */
  health: AccountHealth;
  /** Compact traffic-light tone for Sidebar's QuotaPill. */
  pillTone: Level;
  /** Latest `observed_at` ISO timestamp across members, if any. */
  observedAt?: string;
};

export type MergeCandidate = {
  entry: PoolAccountEntry;
  /** Representative instance ref to pass alongside the current account in merge requests. */
  target: AccountQuota;
  /** True when both sides share the same masked email hint (shown as a visual clue, never auto-merged). */
  sameMaskedEmail: boolean;
};

const AUTO_LABEL_RE = /^本机\s+.+\s+登录$/;

export function accountInstanceKey(a: AccountQuota): string {
  return `${accountNodeId(a) || "local"}:${a.account.id}`;
}

export function memberNodeLabel(a: AccountQuota, localNodeName: string): string {
  const nid = accountNodeId(a);
  return nid ? (a.node_name || nid) : localNodeName;
}

function isCustomLabel(label: string | undefined | null): boolean {
  const trimmed = label?.trim();
  return !!trimmed && !AUTO_LABEL_RE.test(trimmed);
}

function hasQuotaWindows(a: AccountQuota): boolean {
  return a.status.rate_limits.length > 0 || a.status.limits.some((g) => g.windows.length > 0);
}

function parseTimeMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function snapshotTimestampMs(a: AccountQuota): number {
  return Math.max(parseTimeMs(a.status.as_of), parseTimeMs(a.observed_at));
}

function sourceRank(source: AccountQuota["status"]["source"]): number {
  if (source === "live") return 2;
  if (source === "snapshot") return 1;
  return 0;
}

/** Sorts members for display: centre hub first, then online nodes, then node name & account id. */
export function sortMembersForDisplay(members: readonly AccountQuota[]): AccountQuota[] {
  return [...members].sort((a, b) => {
    const aLocal = !accountNodeId(a) ? 0 : 1;
    const bLocal = !accountNodeId(b) ? 0 : 1;
    if (aLocal !== bLocal) return aLocal - bLocal;
    const aOnline = a.node_online !== false ? 0 : 1;
    const bOnline = b.node_online !== false ? 0 : 1;
    if (aOnline !== bOnline) return aOnline - bOnline;
    const aNode = a.node_name || accountNodeId(a) || "";
    const bNode = b.node_name || accountNodeId(b) || "";
    const nodeCmp = aNode.localeCompare(bNode);
    if (nodeCmp !== 0) return nodeCmp;
    return a.account.id.localeCompare(b.account.id);
  });
}

/** Picks the most authoritative member snapshot for shared quota, plan, models & reset credits. */
export function pickPrimaryMember(members: readonly AccountQuota[]): AccountQuota {
  if (members.length === 1) return members[0];
  return [...members].sort((a, b) => {
    // 1. Online before offline.
    const aOnline = a.node_online !== false ? 1 : 0;
    const bOnline = b.node_online !== false ? 1 : 0;
    if (aOnline !== bOnline) return bOnline - aOnline;
    // 2. Logged in before logged out.
    const aIn = a.status.logged_in ? 1 : 0;
    const bIn = b.status.logged_in ? 1 : 0;
    if (aIn !== bIn) return bIn - aIn;
    // 3. Has quota windows before empty.
    const aQuota = hasQuotaWindows(a) ? 1 : 0;
    const bQuota = hasQuotaWindows(b) ? 1 : 0;
    if (aQuota !== bQuota) return bQuota - aQuota;
    // 4. Live before snapshot before unknown.
    const srcDiff = sourceRank(b.status.source) - sourceRank(a.status.source);
    if (srcDiff !== 0) return srcDiff;
    // 5. Fresher observation timestamp wins.
    const tsDiff = snapshotTimestampMs(b) - snapshotTimestampMs(a);
    if (tsDiff !== 0) return tsDiff;
    // 6. Tie-breaker: reached / higher used percent so exhaustion is never masked by an equal-age copy.
    const aReached = a.status.limit_reached ? 1 : 0;
    const bReached = b.status.limit_reached ? 1 : 0;
    if (aReached !== bReached) return bReached - aReached;
    const aUsed = tightest([{ windows: a.status.rate_limits }])?.window.used_percent ?? -1;
    const bUsed = tightest([{ windows: b.status.rate_limits }])?.window.used_percent ?? -1;
    if (aUsed !== bUsed) return bUsed - aUsed;
    // 7. Deterministic fallback: centre hub first, then node name & id.
    const aLocal = !accountNodeId(a) ? 0 : 1;
    const bLocal = !accountNodeId(b) ? 0 : 1;
    if (aLocal !== bLocal) return aLocal - bLocal;
    return accountInstanceKey(a).localeCompare(accountInstanceKey(b));
  })[0];
}

function buildEntry(
  rawMembers: readonly AccountQuota[],
  poolGroup?: string,
  groupSource?: AccountPoolGroupSource,
): PoolAccountEntry {
  const members = sortMembersForDisplay(rawMembers);
  const primary = pickPrimaryMember(members);
  const merged = members.length > 1;
  const provider = primary.account.provider;

  const customLabelMember = members.find((m) => isCustomLabel(m.account.label));
  const displayName =
    customLabelMember?.account.label?.trim() || primary.account.label?.trim() || primary.account.id;

  const agentSet = new Set<string>();
  for (const m of members) {
    for (const ag of m.agents) agentSet.add(ag);
  }
  const agents = [...agentSet];

  const onlineMembers = members.filter((m) => m.node_online !== false);
  const allOffline = onlineMembers.length === 0;
  const anyOffline = onlineMembers.length < members.length;
  const onlineCount = onlineMembers.length;

  // Risk breaker on any member means the underlying vendor account is at risk everywhere.
  const atRisk =
    onlineMembers.find((m) => !!m.at_risk)?.at_risk ?? members.find((m) => !!m.at_risk)?.at_risk;

  const activeScope = allOffline ? members : onlineMembers;
  const loggedInActive = activeScope.filter((m) => m.status.logged_in);
  const anyLoggedIn = loggedInActive.length > 0;

  const allEgressBlocked = loggedInActive.length > 0 && loggedInActive.every((m) => !!m.egress_block);
  const anyEgressBlocked = loggedInActive.some((m) => !!m.egress_block);
  const egressBlock = allEgressBlocked ? loggedInActive[0]?.egress_block : undefined;

  const tightestWindow = tightest([{ windows: primary.status.rate_limits }])?.window;
  const usedPercent = tightestWindow
    ? Math.max(0, Math.min(100, Math.round(tightestWindow.used_percent)))
    : 0;
  const limitReached = primary.status.limit_reached || (tightestWindow != null && usedPercent >= 100);

  const unavailable = allOffline || !anyLoggedIn || !!atRisk || allEgressBlocked || limitReached;

  const allWindows = [
    ...primary.status.rate_limits,
    ...primary.status.limits.slice(1).flatMap((g) => g.windows),
  ];
  const health: AccountHealth =
    !anyLoggedIn || !!atRisk || allEgressBlocked || primary.status.limit_reached
      ? "danger"
      : allWindows.length > 0
        ? level(Math.max(...allWindows.map((w) => w.used_percent)))
        : "unknown";

  const pillTone: Level = unavailable
    ? "danger"
    : tightestWindow
      ? level(tightestWindow.used_percent, primary.status.limit_reached)
      : "ok";

  let latestObservedMs = 0;
  let observedAt: string | undefined;
  for (const m of members) {
    const ms = parseTimeMs(m.observed_at);
    if (ms > latestObservedMs) {
      latestObservedMs = ms;
      observedAt = m.observed_at ?? undefined;
    }
  }

  return {
    key: merged && poolGroup ? `group:${provider}:${poolGroup}` : `inst:${accountInstanceKey(members[0])}`,
    provider,
    members,
    primary,
    merged,
    poolGroup: merged ? poolGroup : undefined,
    groupSource: merged ? groupSource : undefined,
    displayName,
    agents,
    allOffline,
    anyOffline,
    onlineCount,
    atRisk,
    anyLoggedIn,
    allEgressBlocked,
    anyEgressBlocked,
    egressBlock,
    tightestWindow,
    usedPercent,
    limitReached,
    unavailable,
    health,
    pillTone,
    observedAt,
  };
}

/** Wraps a single node instance without merging (used when filtering to one specific node). */
export function singlePoolEntry(account: AccountQuota): PoolAccountEntry {
  return buildEntry([account]);
}

/**
 * Aggregates concrete per-node `AccountQuota` records into deduplicated logical pool accounts
 * according to hub-assigned `pool_group` ids, preserving first-seen order.
 */
export function groupPoolAccounts(accounts: readonly AccountQuota[]): PoolAccountEntry[] {
  const buckets: {
    groupKey?: string;
    members: AccountQuota[];
  }[] = [];
  const byGroupKey = new Map<string, { groupKey: string; members: AccountQuota[] }>();

  for (const acc of accounts) {
    const rawGroup = acc.pool_group?.trim();
    if (rawGroup) {
      const composite = `${acc.account.provider}::${rawGroup}`;
      let bucket = byGroupKey.get(composite);
      if (!bucket) {
        bucket = { groupKey: rawGroup, members: [] };
        byGroupKey.set(composite, bucket);
        buckets.push(bucket);
      }
      bucket.members.push(acc);
    } else {
      buckets.push({ members: [acc] });
    }
  }

  return buckets.map((b) => {
    const source: AccountPoolGroupSource | undefined =
      b.members.length > 1
        ? b.members.some((m) => m.pool_group_source === "manual")
          ? "manual"
          : "auto"
        : undefined;
    return buildEntry(b.members, b.groupKey, source);
  });
}

function normalizedEmails(entry: PoolAccountEntry): Set<string> {
  const set = new Set<string>();
  for (const m of entry.members) {
    const email = m.status.email?.trim().toLowerCase();
    if (email && email !== "***") set.add(email);
  }
  return set;
}

/**
 * Lists other same-provider logical accounts that can be manually merged with `entry`,
 * sorting ones with the same masked email first as a visual hint.
 */
export function mergeCandidatesFor(
  entry: PoolAccountEntry,
  allEntries: readonly PoolAccountEntry[],
): MergeCandidate[] {
  const ownEmails = normalizedEmails(entry);
  const candidates: MergeCandidate[] = [];
  for (const other of allEntries) {
    if (other.key === entry.key || other.provider !== entry.provider) continue;
    const otherEmails = normalizedEmails(other);
    let sameMaskedEmail = false;
    for (const email of ownEmails) {
      if (otherEmails.has(email)) {
        sameMaskedEmail = true;
        break;
      }
    }
    candidates.push({
      entry: other,
      target: other.primary,
      sameMaskedEmail,
    });
  }
  return candidates.sort((a, b) => Number(b.sameMaskedEmail) - Number(a.sameMaskedEmail));
}
