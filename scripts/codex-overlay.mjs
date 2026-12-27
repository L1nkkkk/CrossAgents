// Build a standalone staging directory. Never modify the live vendors checkout or push it.
import {
  closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, readSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { signMinisign, TAURI_UPDATE_PUBKEY, verifyManifest, verifyMinisign } from "./release-signing.mjs";
import { rehearsalKeys } from "./ui-package.mjs";
import { checkModels, MAX_INDEX, MAX_MODEL, modelUrl, parseJson, sha256, slug, stable } from "./model-overlay.mjs";

// Only called with fixed paths or canonical paths checked against the entry.
function readRegular(dir, url, limit, single = false) {
  const parts = url.split("/");
  if (parts.some(s => !/^[a-z0-9][a-z0-9._-]*$/.test(s))) throw Error("非法文件路径");
  const file = parts.pop();
  let parent = resolve(dir);
  for (const part of ["", ...parts]) {
    parent = join(parent, part);
    if (!lstatSync(parent).isDirectory()) throw Error("目录包含链接或非目录 " + url);
  }
  const path = join(parent, file);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw Error("需要限长普通文件 " + url);
  if (single && !isDeepStrictEqual(readdirSync(parent), [file])) throw Error("包目录只能包含 " + file);
  // Bound the read even if an editor replaces or grows a staged file.
  const fd = openSync(path, "r");
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || !opened.isFile()) throw Error("文件已替换 " + url);
    const bytes = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, null);
      if (!count) break;
      used += count;
    }
    if (used !== stat.size) throw Error("文件大小已改变 " + url);
    return bytes.subarray(0, used);
  } finally {
    closeSync(fd);
  }
}

export function signedBase(dir, pub = TAURI_UPDATE_PUBKEY) {
  const bytes = readRegular(dir, "index.json", MAX_INDEX);
  const sig = readRegular(dir, "index.json.sig", 64 * 1024);
  verifyMinisign(bytes, new TextDecoder("utf-8", { fatal: true }).decode(sig), pub);
  return parseJson(bytes);
}

function legacyCatalog(index) {
  if (index.schema !== 1 || !Array.isArray(index.vendors)) throw Error("需要 schema 1 的官方索引");
  const seen = new Set();
  for (const v of index.vendors) {
    if (!slug(v.name) || seen.has(v.name) || v.name === "codex" || typeof v.version !== "string") {
      throw Error("普通厂商无效、重复或包含 Codex 数据包");
    }
    seen.add(v.name);
    if ("model_overlays_v1" in v || "codex_efforts" in v) throw Error("普通厂商不能包含托管数据包");
    if (v.files !== undefined && !Array.isArray(v.files)) throw Error("无效的普通厂商文件列表");
    for (const file of v.files ?? []) {
      for (const value of [file.path, file.url]) {
        if (typeof value !== "string" || !value) throw Error("无效的普通厂商文件路径");
        const path = new URL(decodeURIComponent(value), "https://example.invalid/").pathname;
        if (/(^|\/)(models\.json\/*$|overlays\/+(models|codex)(\/|$))/i.test(path)) {
          throw Error("普通厂商不能包含托管数据包");
        }
      }
    }
  }
}

// An ordinary vendor rebuild must not silently remove or republish an old overlay.
export function checkTransition(before, after, readPayload, policy = {}) {
  legacyCatalog(before);
  legacyCatalog(after);
  checkModels(before, after, readPayload, policy);
  const prior = before.codex_efforts;
  const next = after.codex_efforts;
  if (next === undefined) {
    if (prior) throw Error("重建索引丢失了 codex_efforts");
    return;
  }
  const version = stable(next.version);
  if (prior && !isDeepStrictEqual(prior, next) && version <= stable(prior.version)) {
    throw Error("修改包内容时必须递增版本号");
  }
  const url = "overlays/codex/" + next.version + "/plugin.toml";
  if (!version || next.name !== "codex" || next.kind !== "overlay" ||
      "model_overlays_v1" in next || "models" in next ||
      !Array.isArray(next.files) || next.files.length !== 1 ||
      next.files[0].path !== "plugin.toml" || next.files[0].url !== url) {
    throw Error("无效的 Codex 数据包");
  }
  const min = stable(next.min_hub_version);
  if (policy.rehearsalHub ? min > stable(policy.rehearsalHub) : !policy.dry && min <= stable("0.4.9")) {
    throw Error("旧 Hub 尚未支持安全切换");
  }
  const bytes = readPayload(url);
  if (sha256(bytes) !== next.files[0].sha256) throw Error("Codex 载荷校验失败");
  // The closed TOML subset emitted by buildOverlay. Never let models or
  // other plugin settings into the legacy efforts slot, even if re-signed.
  const toml = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/#[^\n]*/g, "").trim();
  const match = /^name[ \t]*=[ \t]*(["'])codex\1[ \t]*\r?\n\s*efforts[ \t]*=[ \t]*\[([^\]]*)\]$/.exec(toml);
  const levels = match?.[2].replace(/,\s*$/, "").split(",").map(s => /^(["'])([a-z][a-z0-9_-]{0,31})\1$/.exec(s.trim())?.[2]);
  if (!levels || !levels.every(slug) || levels.length > 16 || new Set(levels).size !== levels.length) {
    throw Error("无效的 Codex 档位清单");
  }
}

export function buildOverlay(base, version, minimum, efforts, keys, generatedAt = new Date().toISOString()) {
  legacyCatalog(base);
  const old = base.codex_efforts;
  if (stable(version) <= stable(old ? old.version : "0.0.0")) throw Error("包版本必须递增");
  stable(minimum);
  if (!Array.isArray(efforts) || efforts.length < 1 || efforts.length > 16 ||
      !efforts.every(slug) ||
      new Set(efforts).size !== efforts.length) throw Error("需要 1 至 16 个不重复的有效档位");
  const payload = Buffer.from('name = "codex"\nefforts = [' + efforts.map(x => JSON.stringify(x)).join(", ") + ']\n');
  const url = "overlays/codex/" + version + "/plugin.toml";
  const entry = {
    name: "codex", display_name: "Codex", kind: "overlay", version, min_hub_version: minimum,
    files: [{ path: "plugin.toml", url, sha256: sha256(payload) }],
  };
  const index = Buffer.from(JSON.stringify({ ...base, generated_at: generatedAt, codex_efforts: entry }, null, 2) + "\n");
  if (index.length > MAX_INDEX) throw Error("索引超过 Hub 上限");
  const sig = signMinisign(index, "index.json", keys.secret, keys.pub, version);
  return { payload, url, index, sig };
}

function put(dir, url, bytes) {
  const payload = join(dir, url);
  mkdirSync(join(payload, ".."), { recursive: true });
  writeFileSync(payload, bytes, { flag: "wx" });
}

export function stage(dir, bundle) {
  put(dir, bundle.url, bundle.payload);
  put(dir, "index.json", bundle.index);
  put(dir, "index.json.sig", bundle.sig);
}

const readOverlay = dir => url => readRegular(dir, url, url.endsWith("/models.json") ? MAX_MODEL : 16 * 1024 * 1024, true);
const qoderUrl = "vendors/qoder-cn/plugin.toml";
const rehearsalHub = "0.4.9"; // Matches the isolated Rust fixtures, never used by --check.
const fixtures = new URL("../crates/plugins/src/model_overlay/fixtures/", import.meta.url);

function verifyTree(dir, before, pub, policy) {
  const next = signedBase(dir, pub);
  checkTransition(before, next, readOverlay(dir), policy);
  const qoder = next.vendors.find(v => v.name === "qoder-cn");
  if (qoder && (next.model_overlays_v1 || policy.rehearsalHub)) {
    const file = qoder.files.find(f => f.path === "plugin.toml");
    if (file?.url !== qoderUrl || sha256(readRegular(dir, qoderUrl, 16 * 1024 * 1024)) !== file.sha256) {
      throw Error("Qoder CN 普通载荷缺失或不匹配");
    }
  }
  return next;
}

export function checkRehearsal(root) {
  const pub = readRegular(root, "test.pub", 4096).toString("base64");
  const policy = { rehearsalHub };
  const base = verifyTree(join(root, "base"), { schema: 1, vendors: [] }, pub, policy);
  const a = verifyTree(join(root, "A"), base, pub, policy);
  const b = verifyTree(join(root, "B"), a, pub, policy);
  const expectedB = parseJson(readFileSync(new URL("index.json", fixtures))).model_overlays_v1;
  const expectedA = structuredClone(expectedB);
  expectedA[0].version = "1.0.0";
  expectedA[0].files[0].url = modelUrl("codex", "1.0.0");
  expectedA[0].files[0].sha256 = sha256(readFileSync(new URL("codex-a.json", fixtures)));
  if (base.model_overlays_v1 || !base.codex_efforts || base.vendors.length !== 1 || base.vendors[0].name !== "qoder-cn" ||
      !isDeepStrictEqual(b.model_overlays_v1, expectedB) || !isDeepStrictEqual(a.model_overlays_v1, expectedA) ||
      ![a, b].every(index => isDeepStrictEqual(index.vendors, base.vendors) &&
        isDeepStrictEqual(index.codex_efforts, base.codex_efforts))) throw Error("演练索引与基线或 Rust 夹具不一致");
  return { base, a, b };
}

export function rehearseModels() {
  const keys = rehearsalKeys();
  const generated = "2026-01-01T00:00:00.000Z";
  const qoder = Buffer.from('name = "qoder-cn"\napi_host = "gateway.example.invalid"\n');
  const vendor = {
    name: "qoder-cn", version: "1.0.2", kind: "overlay", display_name: "Qoder CN",
    files: [{ path: "plugin.toml", url: qoderUrl, sha256: sha256(qoder) }],
  };
  const legacy = buildOverlay({ schema: 1, vendors: [vendor] }, "1.0.0", rehearsalHub, ["low", "high"], keys, generated);
  const root = mkdtempSync(join(tmpdir(), "crossagents-models-"));
  try {
    put(root, "test.pub", Buffer.from(keys.pub, "base64"));
    const base = join(root, "base");
    stage(base, legacy);
    put(base, qoderUrl, qoder);
    let previous = signedBase(base, keys.pub);
    const files = new Map([[qoderUrl, qoder], [legacy.url, legacy.payload]]);
    for (const [label, version] of [["A", "1.0.0"], ["B", "2.0.0"]]) {
      const entries = new Map(previous.model_overlays_v1?.map(e => [e.name, e]));
      const updates = [["codex", version, "codex-" + label.toLowerCase() + ".json"]];
      if (label === "A") updates.push(["claude", "1.0.0", "claude.json"]);
      for (const [name, v, fixture] of updates) {
        const payload = readFileSync(new URL(fixture, fixtures));
        const url = modelUrl(name, v);
        if (files.has(url)) throw Error("禁止覆盖模型包 " + url);
        files.set(url, payload);
        entries.set(name, {
          name, kind: "overlay", version: v, min_hub_version: rehearsalHub,
          files: [{ path: "models.json", url, sha256: sha256(payload) }],
        });
      }
      const dir = join(root, label);
      const data = { ...previous, model_overlays_v1: [...entries.values()] };
      checkTransition(previous, data, url => files.get(url), { rehearsalHub });
      const index = Buffer.from(JSON.stringify(data, null, 2) + "\n");
      for (const [url, bytes] of files) put(dir, url, bytes);
      put(dir, "index.json", index);
      put(dir, "index.json.sig", signMinisign(index, "index.json", keys.secret, keys.pub, version));
      previous = signedBase(dir, keys.pub);
    }
    checkRehearsal(root);
    return root;
  } catch (e) {
    rmSync(root, { recursive: true, force: true });
    throw e;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === "--rehearse-models" && args.length === 1) {
    console.log(rehearseModels());
    process.exit(0);
  }
  if (args[0] === "--check-rehearsal" && args.length === 2) {
    checkRehearsal(args[1]);
    console.log("测试公钥验签通过，已核对 base → A → B（仅隔离演练）");
    process.exit(0);
  }
  const policy = {};
  if (args.at(-2) === "--first-model-hub") policy.firstModelHub = args.splice(-2)[1];
  const [mode, source, version, minimum, ...efforts] = args;
  if (mode === "--check" && source && version && args.length === 3) {
    verifyTree(version, signedBase(source), TAURI_UPDATE_PUBKEY, policy);
    console.log("已核对前后索引签名、版本与托管载荷");
    process.exit(0);
  }
  if (!["--dry-run", "--sign"].includes(mode) || !source || !efforts.length) {
    throw Error("node scripts/codex-overlay.mjs --dry-run|--sign <厂商源目录> <包版本> <最低 Hub 版本> <档位...>");
  }
  const base = signedBase(source);
  const dry = mode === "--dry-run";
  policy.dry = dry;
  if (!dry && stable(minimum) <= stable("0.4.9")) throw Error("旧 Hub 尚未支持安全切换");
  stable(version);
  if (existsSync(join(source, "overlays", "codex", version))) throw Error("此版本目录已经存在");
  checkModels(base, base, readOverlay(source), policy);
  const keys = dry ? rehearsalKeys() : {
    pub: TAURI_UPDATE_PUBKEY,
    secret: process.env.TAURI_SIGNING_PRIVATE_KEY || readFileSync(join(homedir(), ".tauri", "crossagents.key"), "utf8"),
  };
  const bundle = buildOverlay(base, version, minimum, efforts, keys);
  checkTransition(base, parseJson(bundle.index), url => url === bundle.url ? bundle.payload : readOverlay(source)(url), policy);
  if (!dry) verifyManifest(bundle.index, bundle.sig);
  const out = mkdtempSync(join(tmpdir(), "crossagents-codex-"));
  stage(out, bundle);
  if (dry) writeFileSync(join(out, "test.pub"), Buffer.from(keys.pub, "base64"));
  console.log(dry ? "临时签名演练" : "已签名，尚未发布", out);
}
