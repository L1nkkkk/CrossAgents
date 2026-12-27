// Offline preflight for crates/plugins/src/model_overlay/parse.rs. Use the same
// raw fixtures in both suites. No general PluginConfig or executable payloads.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

export const MAX_INDEX = 2 * 1024 * 1024;
export const MAX_MODEL = 512 * 1024;
export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
export const slug = s => typeof s === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(s);

export function stable(version) {
  if (typeof version !== "string" || !/^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(version)) {
    throw Error("需要稳定版本号 x.y.z");
  }
  return version.split(".").reduce((v, n) => v * 1000000000n + BigInt(n), 0n);
}

// Inspect tokens before JSON.parse can discard escaped duplicate keys or
// turn a float (e.g. 1.0 or 1e0) into an integer. JSON.parse checks grammar.
export function parseJson(bytes, model = false) {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const objects = [];
  const tokens = /("(?:[^"\\]|\\.)*")(\s*:\s*)?|[{}\[\]]|[^"{}\[\]]+/gy;
  for (const match of text.matchAll(tokens)) {
    const [token, quoted, colon] = match;
    if (token === "{" || token === "[") {
      if (objects.length >= 127) throw Error("JSON 嵌套过深");
      objects.push(token === "{" ? new Set() : null);
    } else if (token === "}" || token === "]") {
      objects.pop();
    } else if (colon) {
      const key = JSON.parse(quoted);
      const seen = objects.at(-1);
      if (!seen || seen.has(key)) throw Error("JSON 重复键或非法键 " + key);
      seen.add(key);
      if ((key === "schema" && objects.length === 1) || (model && key === "context_window")) {
        const start = match.index + token.length;
        if (!/^\d+\s*[,}]/.test(text.slice(start))) throw Error("需要整数 " + key);
      }
    }
  }
  return JSON.parse(text);
}

function fields(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("需要 JSON 对象");
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key) || value[key] === null) throw Error("未知字段或空值 " + key);
  }
}

function list(value, max, label) {
  if (!Array.isArray(value) || value.length > max) throw Error("无效或超长数组 " + label);
  return value;
}

// Read the checked-in registry, never the user's plugins or CLI cache.
// The built-ins use literal string arrays with an optional trailing comma.
const plugins = new URL("../crates/plugins/", import.meta.url);
const registry = readFileSync(new URL("src/vendor.rs", plugins), "utf8");
const manifests = /manifest_toml:\s*include_str!\("\.\.\/agents\/([\w-]+)\.toml"\)/g;
const builtins = new Set(Array.from(registry.matchAll(manifests), m => m[1]));

function reservedAliases(name) {
  if (!builtins.has(name)) throw Error("未知内置厂商 " + name);
  const toml = readFileSync(new URL("agents/" + name + ".toml", plugins), "utf8");
  const fallback = toml.match(/^fallback\s*=\s*(\[[^\]]*\])/m)?.[1];
  if (!fallback && /^fallback\b/m.test(toml)) throw Error("无法读取内置模型 " + name);
  return new Set(["auto", "default", ...JSON.parse((fallback ?? "[]").replace(/,\s*\]$/, "]"))]);
}

export function validatePayload(name, bytes) {
  if (bytes.length > MAX_MODEL) throw Error("模型载荷超过 512 KiB");
  const data = parseJson(bytes, true);
  fields(data, ["schema", "name", "models", "remove"]);
  if (data.schema !== 1 || data.name !== name) throw Error("错误的模型包 schema 或厂商");
  const reserved = reservedAliases(name);
  const ids = new Set();
  function claim(id) {
    if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || ids.has(id)) {
      throw Error("模型 ID、别名或删除项非法或冲突");
    }
    ids.add(id);
  }
  for (const id of list(data.remove ?? [], 512, "remove")) claim(id);
  for (const model of list(data.models, 512, "models")) {
    fields(model, ["id", "name", "aliases", "efforts", "context_window", "image"]);
    claim(model.id);
    const label = model.name;
    if (label !== undefined && (typeof label !== "string" || !/^[\p{L}\p{N} ._()+-]{1,128}$/u.test(label) ||
        label.trim() !== label || /^-| -\S/.test(label))) throw Error("无效的模型显示名");
    for (const alias of list(model.aliases ?? [], 8, "aliases")) {
      if (reserved.has(alias)) throw Error("别名占用内置模型 " + alias);
      claim(alias);
    }
    const efforts = list(model.efforts ?? [], 16, "efforts");
    if (!efforts.every(slug) || new Set(efforts).size !== efforts.length) throw Error("无效的模型档位");
    const n = model.context_window;
    if (n !== undefined && (!Number.isSafeInteger(n) || n < 1)) throw Error("无效的 context_window");
    if ("image" in model && typeof model.image !== "boolean") throw Error("无效的 image");
  }
  return data;
}

export function modelUrl(name, version) {
  return "overlays/models/v1/" + name + "/" + version + "/models.json";
}

function entries(index) {
  const result = new Map();
  if (!("model_overlays_v1" in index)) return result;
  for (const entry of list(index.model_overlays_v1, builtins.size, "model_overlays_v1")) {
    fields(entry, ["name", "kind", "version", "min_hub_version", "files"]);
    const { name, version, files } = entry;
    if (!builtins.has(name) || result.has(name) || entry.kind !== "overlay" || !stable(version)) {
      throw Error("未知、重复或无效的模型包");
    }
    stable(entry.min_hub_version);
    const [file] = list(files, 1, "files");
    fields(file, ["path", "url", "sha256"]);
    if (file.path !== "models.json" || file.url !== modelUrl(name, version) ||
        typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(file.sha256)) {
      throw Error("模型文件路径或摘要无效");
    }
    result.set(name, entry);
  }
  return result;
}

function checkPayload(entry, readPayload) {
  const [file] = entry.files;
  const payload = readPayload(file.url);
  if (sha256(payload) !== file.sha256) throw Error("模型载荷 SHA-256 不匹配 " + file.url);
  validatePayload(entry.name, payload);
}

export function checkModels(before, after, readPayload, { firstModelHub, rehearsalHub } = {}) {
  const prior = entries(before);
  const next = entries(after);
  if (!("model_overlays_v1" in before || "model_overlays_v1" in after)) return;

  for (const key of Object.keys(before)) {
    if (!Object.hasOwn(after, key)) throw Error("重建索引丢失了 " + key);
    if (!["generated_at", "vendors", "codex_efforts", "model_overlays_v1"].includes(key) &&
        !isDeepStrictEqual(before[key], after[key])) throw Error("重建索引修改了原字段 " + key);
  }
  for (const vendor of before.vendors) {
    const replacement = after.vendors.find(v => v.name === vendor.name);
    if (!replacement) throw Error("丢失普通厂商 " + vendor.name);
    if (vendor.version === replacement.version && !isDeepStrictEqual(vendor, replacement)) {
      throw Error("普通厂商同版内容变更 " + vendor.name);
    }
  }
  for (const [name, old] of prior) {
    const entry = next.get(name);
    if (!entry) throw Error("丢失模型包 " + name);
    if (!isDeepStrictEqual(entry, old)) {
      if (stable(entry.version) <= stable(old.version)) throw Error("修改模型包必须递增版本号");
      checkPayload(old, readPayload); // Historical version must still exist in the new tree.
    }
  }
  if (!next.size) return;
  if (!rehearsalHub && (!firstModelHub || stable(firstModelHub) <= stable("0.4.10"))) {
    throw Error("需指定首个支持模型包的正式 Hub 版本 --first-model-hub，必须高于 0.4.10");
  }
  const floor = stable(rehearsalHub ?? firstModelHub);
  for (const entry of next.values()) {
    const min = stable(entry.min_hub_version);
    if (min < floor || (rehearsalHub && min > stable(rehearsalHub))) {
      throw Error("模型包最低 Hub 版本不符合门槛 " + entry.name);
    }
    checkPayload(entry, readPayload);
  }
}
