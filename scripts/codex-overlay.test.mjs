import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { linkSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildOverlay, checkRehearsal, checkTransition, rehearseModels, signedBase, stage } from "./codex-overlay.mjs";
import { MAX_INDEX, MAX_MODEL, parseJson, sha256, validatePayload } from "./model-overlay.mjs";
import { signMinisign } from "./release-signing.mjs";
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

const fixtures = new URL("../crates/plugins/src/model_overlay/fixtures/", import.meta.url);
const fixture = name => readFileSync(new URL(name, fixtures));
const rustIndex = parseJson(fixture("index.json"));
const rehearsal = { rehearsalHub: "0.4.9" };
const codexA = "overlays/models/v1/codex/1.0.0/models.json";
const codexB = "overlays/models/v1/codex/2.0.0/models.json";
const claude = "overlays/models/v1/claude/1.0.0/models.json";
const payloads = new Map([[codexA, fixture("codex-a.json")], [codexB, fixture("codex-b.json")], [claude, fixture("claude.json")]]);
const read = url => payloads.get(url);
const encode = data => Buffer.from(JSON.stringify(data));

function demo(t) {
  const root = rehearseModels();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("signed base → A → B shares raw Rust files, keeps Qoder CN, efforts and A history separate", t => {
  const root = demo(t);
  const other = demo(t);
  const { base, a, b } = checkRehearsal(root);
  assert.deepEqual(b.model_overlays_v1, rustIndex.model_overlays_v1);
  assert.equal(a.model_overlays_v1[0].files[0].sha256, "7db7e854aca0b9e90cfa2240d0867de4504525c8729ee21e00b334e1b20fab22");
  assert.deepEqual(a.model_overlays_v1[1], b.model_overlays_v1[1]);
  assert.equal(base.model_overlays_v1, undefined);
  assert.notDeepEqual(readFileSync(join(root, "test.pub")), readFileSync(join(other, "test.pub")));
  for (const label of ["base", "A", "B"]) {
    const dir = join(root, label);
    assert.throws(() => signedBase(dir), /Invalid release signature/);
    const raw = readFileSync(join(dir, "index.json"));
    assert.deepEqual(raw, readFileSync(join(other, label, "index.json")));
    // Old VendorIndex only persists these fields. Third-stage clients also
    // read codex_efforts in memory, never the model candidates.
    const { schema, generated_at, vendors, codex_efforts } = JSON.parse(raw);
    const cache = JSON.stringify({ schema, generated_at, vendors });
    assert.doesNotMatch(cache, /models\.json|overlays\/|codex/);
    assert.deepEqual(JSON.parse(cache).vendors, base.vendors);
    assert.deepEqual(codex_efforts, base.codex_efforts);
    assert.deepEqual(vendors.map(v => v.name), ["qoder-cn"]);
    assert.equal(vendors[0].files[0].url, "vendors/qoder-cn/plugin.toml");
    assert.deepEqual(readFileSync(join(dir, codex_efforts.files[0].url)), build().payload);
  }
  for (const [url, bytes] of payloads) assert.deepEqual(readFileSync(join(root, "B", url)), bytes);
  assert.deepEqual(readFileSync(join(root, "A", codexA)), read(codexA));
  const updated = buildOverlay(b, "1.1.0", "0.4.9", ["medium"], keys);
  const next = parseJson(updated.index);
  assert.deepEqual(next.model_overlays_v1, b.model_overlays_v1);
  checkTransition(b, next, url => url === updated.url ? updated.payload : read(url), rehearsal);
});

test("a valid signature is required on each tree, with bounded index and signature reads", t => {
  const root = demo(t);
  for (const label of ["base", "A", "B"]) {
    const path = join(root, label, "index.json");
    const bytes = readFileSync(path);
    writeFileSync(path, Buffer.concat([bytes, Buffer.from(" ")]));
    assert.throws(() => checkRehearsal(root), /Invalid release signature/);
    writeFileSync(path, bytes);
  }
  const path = join(root, "B", "index.json");
  const sig = readFileSync(path + ".sig", "utf8");
  writeFileSync(path + ".sig", sig.replace("timestamp:", "timestamp:0"));
  assert.throws(() => checkRehearsal(root), /Invalid release signature/);
  writeFileSync(path + ".sig", Buffer.alloc(65537));
  assert.throws(() => checkRehearsal(root), /限长普通文件/);
  writeFileSync(path, Buffer.alloc(MAX_INDEX + 1));
  assert.throws(() => checkRehearsal(root), /限长普通文件/);
});

test("detect missing, edited, extra, oversized or linked files before accepting the tree", t => {
  const root = demo(t);
  for (const url of [codexA, codexB, claude, "vendors/qoder-cn/plugin.toml", "overlays/codex/1.0.0/plugin.toml"]) {
    const path = join(root, "B", url);
    const bytes = readFileSync(path);
    unlinkSync(path);
    assert.throws(() => checkRehearsal(root), /ENOENT/);
    writeFileSync(path, bytes.subarray(0, -1));
    assert.throws(() => checkRehearsal(root), /SHA-256|载荷/);
    writeFileSync(path, bytes);
  }
  const path = join(root, "B", codexB);
  writeFileSync(path, Buffer.alloc(MAX_MODEL + 1));
  assert.throws(() => checkRehearsal(root), /限长普通文件/);
  writeFileSync(path, read(codexB));
  writeFileSync(path + ".js", "extra");
  assert.throws(() => checkRehearsal(root), /只能包含/);
  unlinkSync(path + ".js");
  linkSync(path, join(root, "copy"));
  assert.throws(() => checkRehearsal(root), /限长普通文件/);
  unlinkSync(join(root, "copy"));
  const dir = join(path, "..");
  renameSync(dir, join(root, "moved"));
  symlinkSync(join(root, "moved"), dir, "junction");
  assert.throws(() => checkRehearsal(root), /链接/);
});

test("release preflight needs an explicit first capable Hub, independently of the rehearsal", () => {
  const empty = { schema: 1, vendors: [] };
  const check = (min, firstModelHub) => {
    const index = structuredClone(rustIndex);
    for (const e of index.model_overlays_v1) e.min_hub_version = min;
    checkTransition(empty, index, read, { firstModelHub });
  };
  for (const first of [undefined, "0.4.9", "0.4.10", "0.4.11-beta"]) assert.throws(() => check("0.4.11", first));
  for (const min of ["0.4.9", "0.4.10", "0.4.11", "0.04.12", "0.4.12+build"]) assert.throws(() => check(min, "0.4.12"));
  check("0.4.12", "0.4.12");
  check("0.4.100", "0.4.12");
  assert.throws(() => checkTransition(empty, rustIndex, read, { rehearsalHub: "0.4.8" }), /门槛/);
  assert.throws(() => checkTransition(empty, rustIndex, read), /first-model-hub/);
});

test("preserve unrelated extensions and allow an independent Qoder CN or model update", () => {
  const before = { ...base, future: { enabled: true, context_window: null } };
  const next = { ...before, model_overlays_v1: rustIndex.model_overlays_v1 };
  checkTransition(before, parseJson(encode(next)), read, rehearsal);
  assert.throws(() => checkTransition(before, { ...next, future: {} }, read, rehearsal), /原字段/);
  const changed = structuredClone(next);
  changed.vendors[0].display_name = "Qoder CN";
  assert.throws(() => checkTransition(next, changed, read, rehearsal), /同版/);
  changed.vendors[0].version = "1.0.3";
  checkTransition(next, changed, read, rehearsal);
  for (const name of ["codex", "claude", "qoder", "qoder-cn", "with", "cursor", "codebuddy", "gemini", "antigravity"]) {
    validatePayload(name, encode({ schema: 1, name, models: [] }));
  }
});

test("refuse lost slots, downgrade, same-version edits or model leakage to legacy clients", t => {
  const root = demo(t);
  const { a, b } = checkRehearsal(root);
  const reader = url => readFileSync(join(root, "B", url));
  assert.throws(() => checkTransition(b, a, reader, rehearsal), /递增/);
  for (const change of [
    i => delete i.model_overlays_v1, i => i.model_overlays_v1.pop(),
    i => delete i.codex_efforts, i => i.vendors.pop(), i => delete i.generated_at,
    i => i.model_overlays_v1[0].files[0].sha256 = "0".repeat(64),
    i => i.vendors.push(i.model_overlays_v1[1]),
    i => i.vendors[0].files[0].url = "overlays/%6Dodels/v1/claude/1.0.0/hidden",
    i => i.vendors[0].files[0].path = "MODELS.JSON",
    i => i.codex_efforts = i.model_overlays_v1[0],
  ]) {
    const next = structuredClone(b);
    change(next);
    assert.throws(() => checkTransition(b, next, reader, rehearsal), /丢失|递增|托管|无效/);
  }
  const bad = Buffer.from('name = "codex"\nefforts = ["low"]\nmodels = ["bad"]\n');
  const mixed = JSON.parse(build().index);
  mixed.codex_efforts.files[0].sha256 = sha256(bad);
  assert.throws(() => checkTransition(base, mixed, () => bad), /档位/);
});

test("reject malformed model entries and noncanonical paths before reading any payload", () => {
  for (const change of [
    (i, e) => delete e.min_hub_version, (i, e) => e.version = "0.0.0",
    (i, e) => e.version = "1000000000.0.0", (i, e) => e.name = "unknown",
    (i, e) => e.kind = "plugin", (i, e) => e.extra = true,
    (i, e) => e.files.push(e.files[0]), (i, e, f) => f.command = null,
    (i, e, f) => f.path = "plugin.toml", (i, e, f) => f.sha256 = f.sha256.toUpperCase(),
    (i, e) => i.model_overlays_v1.push(e), i => i.model_overlays_v1 = null,
    ...["https://example.invalid/", "../", "overlays/%6dodels/", codexA, codexB + "?q", codexB + "#hash"]
      .map(url => (i, e, f) => f.url = url),
  ]) {
    const index = structuredClone(rustIndex);
    const entry = index.model_overlays_v1[0];
    change(index, entry, entry.files[0]);
    let reads = 0;
    assert.throws(() => checkTransition({ schema: 1, vendors: [] }, index, () => reads++, rehearsal));
    assert.equal(reads, 0);
  }
});

test("use the exact Rust invalid.jsonl lines even when signature and payload digest are valid", t => {
  const dir = mkdtempSync(join(tmpdir(), "model-negative-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function signed(raw) {
    const bytes = Buffer.from(raw);
    writeFileSync(join(dir, "index.json"), bytes);
    writeFileSync(join(dir, "index.json.sig"), signMinisign(bytes, "index.json", keys.secret, keys.pub));
    return signedBase(dir, keys.pub);
  }
  const raw = fixture("index.json").toString();
  for (const key of ["model_overlays_v1", "name", "path"]) {
    const prefix = JSON.stringify(key) + ":";
    assert.throws(() => signed(raw.replace(prefix, prefix + "null," + prefix)), /重复键/);
  }
  for (const line of fixture("invalid.jsonl").toString().trimEnd().split("\n")) {
    const bytes = Buffer.from(line);
    const candidate = structuredClone(rustIndex);
    candidate.model_overlays_v1[0].files[0].sha256 = sha256(bytes);
    const index = signed(encode(candidate));
    assert.throws(() => checkTransition({ schema: 1, vendors: [] }, index,
      url => url === codexB ? bytes : read(url), rehearsal), line);
  }
});

test("closed model schema, exact JSON integer types, aliases, built-in IDs and size limits", () => {
  const valid = { schema: 1, name: "codex", models: [{ id: "id" }] };
  const check = data => validatePayload("codex", encode(data));
  for (const field of ["command", "script", "url", "driver", "protocol", "env", "api_key", "login", "credentials",
    "approval", "permissions", "price", "account", "install", "probe", "proxy", "network", "region", "version"]) {
    assert.throws(() => check({ ...valid, [field]: "bad" }), /未知字段/);
    assert.throws(() => check({ ...valid, models: [{ id: "id", [field]: "bad" }] }), /未知字段/);
  }
  for (const raw of ['{"schema":1.0,"name":"codex","models":[]}', '{"schema":1,"name":"codex","models":[{"id":"a","context_window":1e2}]}']) {
    assert.throws(() => validatePayload("codex", Buffer.from(raw)), /整数/);
  }
  assert.throws(() => validatePayload("codex", Buffer.alloc(MAX_MODEL + 1)), /512/);
  assert.throws(() => validatePayload("codex", Buffer.concat([Buffer.from([0xff]), encode(valid)])));
  assert.throws(() => validatePayload("claude", encode({ ...valid, name: "claude", models: [{ id: "x", aliases: ["haiku"] }] })), /内置模型/);
  for (const patch of [{ remove: ["id"] }, { remove: null }, { models: null }, { efforts: [] }, { name: "claude" },
    { models: Array.from({ length: 513 }, (_, i) => ({ id: "x" + i })) }]) assert.throws(() => check({ ...valid, ...patch }));
  for (const patch of [{ id: "--flag" }, { id: 1 }, { aliases: ["default"] }, { aliases: ["id"] },
    { aliases: Array.from("abcdefghi") }, { image: "true" }, { efforts: ["High"] }, { context_window: 0 },
    { context_window: "42" }, { name: "a\u202eb" }, { name: "a\u0345" }, { name: "a".repeat(129) }]) {
    assert.throws(() => check({ ...valid, models: [{ id: "id", ...patch }] }));
  }
  check({ ...valid, models: [{ id: "id", name: "样例 A-1", context_window: Number.MAX_SAFE_INTEGER, image: false, efforts: [] }] });
});
