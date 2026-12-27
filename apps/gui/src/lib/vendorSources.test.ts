import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginTrustInfo } from "@bindings/PluginTrustInfo";
import type { VendorCatalogEntry } from "@bindings/VendorCatalogEntry";
import type { VendorInstallation } from "@bindings/VendorInstallation";
import type { VendorRelease } from "@bindings/VendorRelease";
import type { VendorSourcesResponse } from "@bindings/VendorSourcesResponse";
import type { VendorSwitchStatus } from "@bindings/VendorSwitchStatus";
import {
  codexVendorActions,
  modelOverlayActions,
  modelOverlayChangesLabel,
  modelOverlayName,
  modelOverlayPending,
  modelOverlayRefreshLabel,
  modelOverlaySummary,
  modelOverlaySurface,
  modelOverlays,
  pluginApprovalFingerprint,
  selectionActionError,
  vendorActionError,
  vendorOutcomeLabel,
  vendorReleaseLabel,
  vendorRows,
} from "./vendorSources.ts";

const builtIn = { kind: "built_in" } satisfies VendorRelease;
const v1 = { kind: "official", version: "1.0.0" } satisfies VendorRelease;
const v2 = { kind: "official", version: "2.0.0" } satisfies VendorRelease;
const officialCodex = { source_id: "official", name: "codex" };

const teamEntry: VendorCatalogEntry = {
  source_id: "team",
  name: "example",
  display_name: "Example",
  version: "2.0.0",
  kind: "vendor",
  update_available: true,
  is_builtin: false,
  signature_verified: false,
};
const teamInstall: VendorInstallation = {
  source_id: teamEntry.source_id,
  name: teamEntry.name,
  version: "1.0.0",
  uninstall_token: "team-install-1",
};

const catalog = (parts: Partial<VendorSourcesResponse>): VendorSourcesResponse =>
  ({ sources: [], entries: [], installed: [], ...parts });

test("a blocked official candidate cannot be applied, even if there is a candidate version", () => {
  const status: VendorSwitchStatus = {
    current: { kind: "local" },
    candidate_version: v2.version,
    blocked_reason: "a local Codex configuration takes precedence",
    rollback_blocked_reason: "local configuration is in use",
    revision: "revision-2",
  };
  assert.equal(vendorReleaseLabel(status.current), "本地配置");
  assert.deepEqual(codexVendorActions(status), {
    install: undefined,
    rollback: undefined,
    uninstall: undefined,
  });
  assert.equal(codexVendorActions({ ...status, install_token: "blocked-token" }).install, undefined);
});

test("the first Codex installation uses the candidate token and can roll back to built-in", () => {
  const before: VendorSwitchStatus = {
    current: builtIn,
    candidate_version: v1.version,
    install_token: "install-v1",
    revision: "built-in-revision",
  };
  assert.equal(vendorReleaseLabel(before.current), "内置");
  assert.deepEqual(codexVendorActions(before).install, { ...officialCodex, install_token: "install-v1" });
  assert.equal(codexVendorActions(before).rollback, undefined);

  const after: VendorSwitchStatus = { current: v1, rollback_target: builtIn, revision: "revision-1" };
  assert.deepEqual(codexVendorActions(after).rollback, { ...officialCodex, revision: "revision-1" });
  assert.equal(vendorOutcomeLabel({ action: "install", previous: builtIn, current: v1, revision: "revision-1" }),
    "安装成功，内置 → v1.0.0");
  assert.equal(vendorOutcomeLabel({ action: "rollback", previous: v1, current: builtIn, revision: "revision-2" }),
    "回退成功，v1.0.0 → 内置");
});

test("after updating, the official release has an offline rollback target and its own uninstall revision", () => {
  const before: VendorSwitchStatus = {
    current: v1,
    candidate_version: v2.version,
    install_token: "install-v2",
    revision: "revision-1",
  };
  assert.deepEqual(codexVendorActions(before).install, { ...officialCodex, install_token: "install-v2" });

  const offline = catalog({
    codex_efforts: {
      current: v2,
      candidate_version: v2.version,
      blocked_reason: "the source failed to sync",
      rollback_target: v1,
      revision: "revision-2",
    },
  });
  const status = offline.codex_efforts!;
  assert.equal(vendorReleaseLabel(status.current), "v2.0.0");
  assert.equal(vendorReleaseLabel(status.rollback_target!), "v1.0.0");
  assert.deepEqual(codexVendorActions(status), {
    install: undefined,
    rollback: { ...officialCodex, revision: "revision-2" },
    uninstall: { name: "codex", revision: "revision-2" },
  });
  assert.equal(codexVendorActions({ ...status, revision: undefined }).rollback, undefined);
  assert.equal(codexVendorActions({ ...status, rollback_blocked_reason: "unverified target" }).rollback, undefined);
  assert.equal(vendorOutcomeLabel({ action: "install", previous: v1, current: v2, revision: "revision-2" }),
    "更新成功，v1.0.0 → v2.0.0");
  assert.equal(vendorOutcomeLabel({ action: "rollback", previous: v2, current: v1, revision: "revision-3" }),
    "回退成功，v2.0.0 → v1.0.0");
});

test("the standalone Codex status takes the place of its official catalog entry only", () => {
  const entry = { ...teamEntry, ...officialCodex, kind: "overlay" } satisfies VendorCatalogEntry;
  const otherEntry = { ...entry, source_id: "third-party" };
  const status: VendorSwitchStatus = { current: v1, revision: "r1" };
  const rows = vendorRows(catalog({ entries: [entry, otherEntry], codex_efforts: status }));
  assert.deepEqual(rows.map((row) => row.key), ["third-party:codex"]);
  assert.ok(vendorRows(catalog({ entries: [entry] }))[0].installBlockedReason);
});

test("an installed vendor stays visible when its remote catalog is empty or unavailable", () => {
  const withoutEntry = vendorRows(catalog({ installed: [teamInstall] }));
  assert.equal(withoutEntry.length, 1);
  assert.equal(withoutEntry[0].installedVersion, "1.0.0");
  assert.deepEqual(withoutEntry[0].uninstall, { name: "example", uninstall_token: "team-install-1" });

  const offline = { ...teamEntry, blocked_reason: "source offline" };
  const withCachedEntry = vendorRows(catalog({ installed: [teamInstall], entries: [offline, offline] }));
  assert.equal(withCachedEntry.length, 1);
  assert.equal(withCachedEntry[0].installBlockedReason, "source offline");
  assert.deepEqual(withCachedEntry[0].uninstall, withoutEntry[0].uninstall);
});

test("same-name entries can only uninstall the installation from its actual source", () => {
  const entryFromAnotherSource = {
    ...teamEntry,
    source_id: "other",
    installed_version: teamInstall.version,
    installed_source_id: teamInstall.source_id,
  };
  const [other, own] = vendorRows(catalog({ entries: [entryFromAnotherSource, teamEntry], installed: [teamInstall] }));
  assert.equal(other.installedVersion, undefined);
  assert.equal(other.uninstall, undefined);
  assert.match(other.installBlockedReason!, /team/);
  assert.deepEqual(own.uninstall, { name: "example", uninstall_token: "team-install-1" });
});

test("a stale uninstall conflict asks for fresh state and the new installation identity replaces the old one", () => {
  const [old] = vendorRows(catalog({ installed: [teamInstall] }));
  const detail = "stale vendor uninstall token; refresh the catalog";
  assert.equal(old.uninstall?.uninstall_token, "team-install-1");
  assert.match(vendorActionError(detail, 409), /已过期.*刷新后/);
  assert.ok(vendorActionError(detail, 409).includes(detail));
  assert.equal(vendorActionError("Hub offline", 500), "Hub offline");

  const replacement = { ...teamInstall, uninstall_token: "team-install-2" };
  const [fresh] = vendorRows(catalog({ installed: [replacement] }));
  assert.equal(fresh.uninstall?.uninstall_token, "team-install-2");
});

test("a hand-edited directory and an older install without a token have no uninstall request", () => {
  const edited = { ...teamInstall, uninstall_blocked_reason: "the installed directory has local changes" };
  const [local] = vendorRows(catalog({ installed: [edited] }));
  assert.equal(local.uninstallBlockedReason, edited.uninstall_blocked_reason);
  assert.equal(local.uninstall, undefined);
  const [matching] = vendorRows(catalog({ entries: [teamEntry], installed: [edited] }));
  assert.equal(matching.installBlockedReason, edited.uninstall_blocked_reason);
  assert.equal(matching.uninstall, undefined);

  const legacy = { ...teamEntry, installed_version: "1.0.0", installed_source_id: "team" };
  const [old] = vendorRows({ sources: [], entries: [legacy] });
  assert.equal(old.installedVersion, "1.0.0");
  assert.ok(old.uninstallBlockedReason);
  assert.equal(old.uninstall, undefined);
  const [unknownOwner] = vendorRows({ sources: [], entries: [{ ...legacy, installed_source_id: undefined }] });
  assert.equal(unknownOwner.installedVersion, undefined);
  assert.ok(unknownOwner.installBlockedReason);
});

test("third-party approval uses the pending fingerprint and supports legacy pending plugins", () => {
  const legacy: PluginTrustInfo = {
    status: "pending",
    fingerprint: "older-fingerprint",
    auto_trust: false,
    overrides_builtin: false,
  };
  assert.equal(pluginApprovalFingerprint(legacy), "older-fingerprint");
  assert.equal(pluginApprovalFingerprint({ ...legacy, pending_fingerprint: "new-fingerprint" }), "new-fingerprint");
  assert.equal(pluginApprovalFingerprint({ ...legacy, status: "approved" }), undefined);
  assert.equal(pluginApprovalFingerprint(undefined), undefined);
});

test("model packages use models:<plugin>, install_token and revision, and blocked states stay disabled", () => {
  const overlay = (status: VendorSwitchStatus) => ({
    name: "codex",
    source_id: "official",
    status,
    refresh: "ready" as const,
  });
  assert.deepEqual(modelOverlayActions(overlay({
    current: builtIn,
    candidate_version: "2.0.0",
    install_token: "token-2",
    revision: "rev-built-in",
  })), {
    install: { source_id: "official", name: "models:codex", install_token: "token-2" },
    rollback: undefined,
  });
  assert.deepEqual(modelOverlayActions(overlay({
    current: v2,
    candidate_version: "3.0.0",
    blocked_reason: "candidate payload has not been verified",
    rollback_target: v1,
    revision: "rev-2",
  })), {
    install: undefined,
    rollback: { source_id: "official", name: "models:codex", revision: "rev-2" },
  });
  assert.deepEqual(modelOverlayActions(overlay({
    current: v2,
    rollback_target: v1,
    rollback_blocked_reason: "rollback target failed verification",
    revision: "rev-2",
  })), { install: undefined, rollback: undefined });
  assert.equal(modelOverlayName("claude"), "models:claude");
});

test("model package summary shows version, source, changes, refresh, notice and rollback target", () => {
  const packed = {
    name: "codex",
    source_id: "official",
    status: {
      current: v1,
      candidate_version: "2.0.0",
      rollback_target: builtIn,
      blocked_reason: "local Codex efforts apply",
      rollback_blocked_reason: "no verified rollback release",
      revision: "rev-1",
    },
    refresh: "failed" as const,
    refresh_error: "signed out",
    notice: "Local effort limits apply",
    changes: { from: builtIn, to: v1, added: ["demo-a"], removed: ["demo-old"], changed: ["demo-fast"] },
  };
  const summary = modelOverlaySummary(packed);
  assert.equal(summary.current, "v1.0.0");
  assert.equal(summary.candidate, "v2.0.0");
  assert.equal(summary.sourceId, "official");
  assert.equal(summary.rollbackTarget, "内置");
  assert.match(summary.changes, /内置 → v1\.0\.0/);
  assert.match(summary.changes, /新增 demo-a/);
  assert.match(summary.changes, /移除 demo-old/);
  assert.match(summary.changes, /变更 demo-fast/);
  assert.match(summary.changes, /账号最终可用性另算/);
  assert.equal(summary.blockedReason, "local Codex efforts apply");
  assert.equal(summary.rollbackBlockedReason, "no verified rollback release");
  assert.equal(summary.notice, "Local effort limits apply");
  assert.equal(summary.refresh, "账号模型重读失败：signed out");
  assert.equal(summary.refreshFailed, true);
  assert.equal(modelOverlayRefreshLabel("pending"), "正在重读账号模型…");
  assert.equal(modelOverlayRefreshLabel("ready"), "账号模型已重读");
  assert.match(modelOverlayChangesLabel(undefined), /尚未校验新载荷/);
  assert.match(modelOverlayChangesLabel({ from: v1, to: v2, added: [], removed: [], changed: [] }), /无变化/);
});

test("an old Hub without model_overlays_v1 keeps the old catalog behavior", () => {
  const old = catalog({ codex_efforts: { current: v1, revision: "r1" } });
  assert.equal(old.model_overlays_v1, undefined);
  assert.deepEqual(modelOverlays(old), []);
  assert.equal(modelOverlayPending(old), false);
  const pending = catalog({ model_overlays_v1: [{
    name: "codex",
    source_id: "official",
    status: { current: v1 },
    refresh: "pending",
  }] });
  assert.equal(modelOverlays(pending).length, 1);
  assert.equal(modelOverlayPending(pending), true);
  assert.equal(modelOverlayPending(undefined), false);
});

test("model packages need both the explicit Hub feature and the state fields", () => {
  const packed: VendorSourcesResponse = catalog({
    entries: [teamEntry],
    codex_efforts: { current: v1, revision: "r1", candidate_version: "2.0.0", install_token: "codex-token" },
    model_overlays_v1: [{
      name: "codex",
      source_id: "official",
      status: {
        current: builtIn,
        candidate_version: "2.0.0",
        install_token: "token-2",
        revision: "rev-1",
      },
      refresh: "ready",
    }],
  });
  // Hub sends model-package state/tokens but did not announce the full-chain capability: no
  // model-package operations, while ordinary vendors and Codex efforts stay available.
  assert.equal(modelOverlaySurface(packed, { show: false, disabled: false }), undefined);
  assert.equal(modelOverlaySurface(packed, { show: true, disabled: true }), undefined);
  assert.equal(vendorRows(packed).length, 1);
  assert.ok(codexVendorActions(packed.codex_efforts!).install);
  const surfaces = modelOverlaySurface(packed, { show: true, disabled: false });
  assert.equal(surfaces?.length, 1);
  assert.equal(modelOverlaySummary(surfaces![0]).actions.install?.name, "models:codex");
  // A Hub that doesn't announce the feature but has no model package fields also shows nothing.
  assert.equal(modelOverlaySurface(catalog({ entries: [teamEntry] }), { show: true, disabled: false }), undefined);
});

test("a 409 model switch asks to reselect without hiding the Hub's message", () => {
  const hub = "模型目录已变化，请重新选择模型";
  assert.match(selectionActionError(hub, 409), /重新选择/);
  const plain = "model demo-a unavailable";
  assert.match(selectionActionError(plain, 409), /重新选择/);
  assert.ok(selectionActionError(plain, 409).includes(plain));
  assert.equal(selectionActionError(plain, 403), plain);
  assert.equal(selectionActionError(plain, 500), plain);
});
