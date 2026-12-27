// Build a standalone staging directory. Never modify the live vendors checkout or push it.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { signMinisign, TAURI_UPDATE_PUBKEY, verifyManifest } from "./release-signing.mjs";
import { rehearsalKeys } from "./ui-package.mjs";

function stable(version) {
  if (typeof version !== "string" || !/^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(version)) {
    throw Error("需要稳定版本号 x.y.z");
  }
  return version.split(".").reduce((v, n) => v * 1000000000n + BigInt(n), 0n);
}

export function signedBase(dir) {
  const bytes = readFileSync(join(dir, "index.json"));
  verifyManifest(bytes, readFileSync(join(dir, "index.json.sig"), "utf8"));
  return JSON.parse(bytes);
}

// An ordinary vendor rebuild must not silently remove or republish an old overlay.
export function checkTransition(before, after, readPayload) {
  if (after.schema !== 1 || !Array.isArray(after.vendors) || after.vendors.some(v => v.name === "codex")) {
    throw Error("普通厂商目录不能包含 Codex 数据包");
  }
  const prior = before.codex_efforts;
  const next = after.codex_efforts;
  if (!next) {
    if (prior) throw Error("重建索引丢失了 codex_efforts");
    return;
  }
  const version = stable(next.version);
  if (prior && !isDeepStrictEqual(prior, next) && version <= stable(prior.version)) {
    throw Error("修改包内容时必须递增版本号");
  }
  const url = "overlays/codex/" + next.version + "/plugin.toml";
  if (!version || next.name !== "codex" || next.kind !== "overlay" ||
      !Array.isArray(next.files) || next.files.length !== 1 ||
      next.files[0].path !== "plugin.toml" || next.files[0].url !== url) {
    throw Error("无效的 Codex 数据包");
  }
  stable(next.min_hub_version);
  if (createHash("sha256").update(readPayload(url)).digest("hex") !== next.files[0].sha256) {
    throw Error("Codex 载荷校验失败");
  }
}

export function buildOverlay(base, version, minimum, efforts, keys) {
  if (base.schema !== 1 || !Array.isArray(base.vendors) || base.vendors.some(v => v.name === "codex")) {
    throw Error("需要 schema 1 的官方索引，旧版 vendors 列表中不能出现 codex");
  }
  const old = base.codex_efforts;
  if (stable(version) <= stable(old ? old.version : "0.0.0")) throw Error("包版本必须递增");
  stable(minimum);
  if (!Array.isArray(efforts) || efforts.length < 1 || efforts.length > 16 ||
      efforts.some(x => typeof x !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(x)) ||
      new Set(efforts).size !== efforts.length) throw Error("需要 1 至 16 个不重复的有效档位");
  const payload = Buffer.from('name = "codex"\nefforts = [' + efforts.map(x => JSON.stringify(x)).join(", ") + ']\n');
  const url = "overlays/codex/" + version + "/plugin.toml";
  const entry = {
    name: "codex", display_name: "Codex", kind: "overlay", version, min_hub_version: minimum,
    files: [{ path: "plugin.toml", url, sha256: createHash("sha256").update(payload).digest("hex") }],
  };
  const index = Buffer.from(JSON.stringify({ ...base, generated_at: new Date().toISOString(), codex_efforts: entry }, null, 2) + "\n");
  if (index.length > 2 * 1024 * 1024) throw Error("索引超过 Hub 上限");
  const sig = signMinisign(index, "index.json", keys.secret, keys.pub, version);
  return { payload, url, index, sig };
}

export function stage(dir, bundle) {
  const payload = join(dir, bundle.url);
  mkdirSync(join(payload, ".."), { recursive: true });
  writeFileSync(payload, bundle.payload, { flag: "wx" });
  writeFileSync(join(dir, "index.json"), bundle.index, { flag: "wx" });
  writeFileSync(join(dir, "index.json.sig"), bundle.sig, { flag: "wx" });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, source, version, minimum, ...efforts] = process.argv.slice(2);
  if (mode === "--check" && source && version && !minimum) {
    const next = signedBase(version);
    checkTransition(signedBase(source), next, url => readFileSync(join(version, url)));
    if (next.codex_efforts && stable(next.codex_efforts.min_hub_version) <= stable("0.4.9")) {
      throw Error("旧 Hub 尚未支持安全切换");
    }
    console.log("已核对前后索引签名、Codex 版本与载荷");
    process.exit(0);
  }
  if (!["--dry-run", "--sign"].includes(mode) || !source || !efforts.length) {
    throw Error("node scripts/codex-overlay.mjs --dry-run|--sign <厂商源目录> <包版本> <最低 Hub 版本> <档位...>");
  }
  const base = signedBase(source);
  const dry = mode === "--dry-run";
  if (!dry && stable(minimum) <= stable("0.4.9")) throw Error("旧 Hub 尚未支持安全切换");
  stable(version);
  if (existsSync(join(source, "overlays", "codex", version))) throw Error("此版本目录已经存在");
  const keys = dry ? rehearsalKeys() : {
    pub: TAURI_UPDATE_PUBKEY,
    secret: process.env.TAURI_SIGNING_PRIVATE_KEY || readFileSync(join(homedir(), ".tauri", "crossagents.key"), "utf8"),
  };
  const bundle = buildOverlay(base, version, minimum, efforts, keys);
  checkTransition(base, JSON.parse(bundle.index), () => bundle.payload);
  if (!dry) verifyManifest(bundle.index, bundle.sig);
  const out = mkdtempSync(join(tmpdir(), "crossagents-codex-"));
  stage(out, bundle);
  if (dry) writeFileSync(join(out, "test.pub"), Buffer.from(keys.pub, "base64"));
  console.log(dry ? "临时签名演练" : "已签名，尚未发布", out);
}
