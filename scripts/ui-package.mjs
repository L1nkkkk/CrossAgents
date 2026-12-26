// The signed descriptor is the only mutable release asset. The archive is decoded in
// memory by the shell, never extracted to the filesystem.
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { signMinisign } from "./release-signing.mjs";

export const APPLICATION = "dev.crossagents.tauri-prototype";
export const archiveName = (revision) => "ui-" + revision + ".caui";
export const channel = (shell) => "ui-v" + shell;

// A throwaway Minisign key pair for local rehearsals. It is never trusted by the app.
export function rehearsalKeys() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const id = randomBytes(8);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const wrap = (blob) => Buffer.from("untrusted comment: temporary test key\n" + blob.toString("base64") + "\n").toString("base64");
  return {
    pub: wrap(Buffer.concat([Buffer.from("Ed"), id, pub])),
    secret: wrap(Buffer.concat([Buffer.from("Ed"), Buffer.alloc(52), id, seed, pub, Buffer.alloc(32)])),
  };
}

export function makePackage(dir, shell, revision, keys) {
  if (!Number.isInteger(revision) || revision < 1 || revision > 0xffffffff) throw Error("界面版本必须为 1 至 4294967295 的整数");
  if (!/^\d+\.\d+\.\d+$/.test(shell)) throw Error("无效的桌面版本");
  const files = [];
  function visit(path, prefix) {
    for (const item of readdirSync(path, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name, "en"))) {
      if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(item.name)) throw Error("无效资源名 " + item.name);
      const full = join(path, item.name);
      const name = prefix + item.name;
      if (item.isDirectory()) { visit(full, name + "/"); continue; }
      if (!item.isFile() || name.length > 240 || (name !== "index.html" && !name.startsWith("assets/"))) throw Error("不支持的资源 " + name);
      let bytes = readFileSync(full);
      if (name === "index.html") {
        const html = bytes.toString("utf8");
        if (!html.includes("Content-Security-Policy") || !html.includes("ipc: http://ipc.localhost") || !html.includes("</head>")) {
          throw Error("只接受 Tauri 生产构建");
        }
        bytes = Buffer.from(html.replace("</head>", '<meta name="crossagents-ui" content="' + revision + '"></head>'));
      }
      files.push([name, bytes.toString("base64")]);
    }
  }
  visit(dir, "");
  if (files.length > 4096 || !files.some(([name]) => name === "index.html") || !files.some(([name]) => name.endsWith(".js"))) throw Error("资源不完整或文件过多");
  const raw = Buffer.from(JSON.stringify(files));
  if (raw.length > 64 * 1024 * 1024) throw Error("资源展开后超过 64 MiB");
  const archive = gzipSync(raw, { level: 9 });
  if (archive.length > 24 * 1024 * 1024) throw Error("资源包超过 24 MiB");
  const payload = Buffer.from(JSON.stringify({
    application: APPLICATION, schema: 1, bridge: 1, shell, revision,
    size: archive.length, sha256: createHash("sha256").update(archive).digest("hex"),
  }));
  const signature = signMinisign(payload, "ui.json", keys.secret, keys.pub, String(revision));
  const descriptor = Buffer.from(JSON.stringify({ payload: payload.toString("base64"), signature }));
  return { archive, descriptor };
}
