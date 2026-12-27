import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildOverlay, checkTransition, signedBase, stage } from "./codex-overlay.mjs";
import { rehearsalKeys } from "./ui-package.mjs";

const keys = rehearsalKeys();
const base = { schema: 1, vendors: [{ name: "qoder-cn", version: "1.0.2" }] };
const build = (src = base, ver = "1.0.0", levels = ["low", "high"], min = "0.4.10") =>
  buildOverlay(src, ver, min, levels, keys);

test("old clients see the same catalog, new clients receive one bounded data file", () => {
  const a = build();
  const index = JSON.parse(a.index);
  assert.deepEqual(index.vendors, base.vendors);
  assert.equal(a.payload.toString(), 'name = "codex"\nefforts = ["low", "high"]\n');
  assert.deepEqual(index.codex_efforts.files, [{
    path: "plugin.toml", url: "overlays/codex/1.0.0/plugin.toml",
    sha256: createHash("sha256").update(a.payload).digest("hex"),
  }]);
  assert.equal(index.codex_efforts.min_hub_version, "0.4.10");
  assert.equal(base.codex_efforts, undefined);
});

test("refuses malformed or ambiguous output and version reuse", () => {
  for (const levels of [[], ["bad\n"], ["A"], ["a","a"], ["a".repeat(33)], ["a/b"], [12],
    Array.from({length:17}, (_, i) => "x"+i)]) assert.throws(() => build(base, "1.0.0", levels));
  for (const v of ["0.0.0", "../1.0.0", "1.0.0-alpha", "1.02.0"]) assert.throws(() => build(base, v));
  assert.throws(() => build(base, "1.0.0", ["low"], "1"));
  assert.throws(() => build({ ...base, vendors: [{ name: "codex" }] }));
  const prev = JSON.parse(build(base,"1.9.0").index);
  assert.throws(() => build(prev, "1.9.0"));
  assert.throws(() => build(prev, "1.8.1"));
  assert.doesNotThrow(() => build(prev, "1.10.0"));
});

test("rehearsal cannot replace an existing package or serve as a trusted official index", () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-stage-test-"));
  try {
    const a = build();
    stage(dir, a);
    assert.deepEqual(readFileSync(join(dir, a.url)), a.payload);
    assert.throws(() => stage(dir, a), /EEXIST/);
    assert.throws(() => signedBase(dir), /Invalid release signature/);
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
});

test("a later ordinary vendor update must preserve the signed Codex payload", () => {
  const a = build();
  const before = JSON.parse(a.index);
  const after = { ...before, vendors: [] };
  assert.doesNotThrow(() => checkTransition(before, after, () => a.payload));
  assert.throws(() => checkTransition(before, base), /丢失/);
  assert.throws(() => checkTransition(before, after, () => Buffer.from("changed")), /载荷/);
  const altered = structuredClone(after);
  altered.codex_efforts.files[0].sha256 = "00".repeat(32);
  assert.throws(() => checkTransition(before, altered, () => a.payload), /递增/);
});
