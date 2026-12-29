import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";

const files = ["index.html","icon-192.png","icon-512.png","apple-touch-icon.png","manifest.webmanifest",
  ...readdirSync("dist/assets").filter(f => !f.includes(".wasm")).sort().map(f => "assets/" + f)];
const manifest = files.map(path => [path, "sha256-" + createHash("sha256").update(readFileSync("dist/" + path)).digest("base64")]);
const base = readFileSync("public/sw.js", "utf8");
const digest = createHash("sha256").update(base).update(JSON.stringify(manifest)).digest("hex").slice(0,16);
const worker = base.replace('const BUILD = "dev";', 'const BUILD = "' + digest + '";')
  .replace('const FILES = [];', 'const FILES = ' + JSON.stringify(manifest) + ';');
if (!worker.includes(digest) || !worker.includes("sha256-")) throw Error("Missing shell manifest");
const entry = readFileSync("dist/index.html", "utf8").match(/<script[^>]+src="\.\/(assets\/[^"]+\.js)"/)?.[1];
if (!entry || !files.includes(entry)) throw Error("Missing PWA entry module");
writeFileSync("dist/sw.js", worker);
// Kept outside the cached shell so a manual check always queries its deployment.
const version = JSON.parse(readFileSync("package.json", "utf8")).version;
writeFileSync("dist/version.json", JSON.stringify({ version, build: digest, entry }) + "\n");
console.log("Offline shell", digest, files.length, "verified assets");
