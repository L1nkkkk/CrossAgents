// Bundle a reviewed text-only extension for the desktop package importer.
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const [, , source, output] = process.argv;
if (!source || !output) throw Error("Usage: node scripts/package-extension.mjs <source-directory> <output.json>");
const root = resolve(source);
const name = basename(root);
if (!/^[a-z][a-z0-9-]*$/.test(name) || name === "calls") throw Error("Use the extension name as directory name");
const files = Object.create(null);
let bytes = 0;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function visit(relative) {
  const path = join(root, relative);
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw Error("Link refused: " + relative);
  if (stat.isDirectory()) {
    for (const item of readdirSync(path).sort()) {
      if (!/^[a-zA-Z0-9_.-]+$/.test(item) || item.endsWith(".") || /^(?:con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(item))
        throw Error("Unsupported path: " + item);
      if (item.startsWith(".") || item === "node_modules")
        throw Error("Remove hidden files and dependencies first: " + item);
      visit(relative ? relative + "/" + item : item);
    }
    return;
  }
  if (!stat.isFile() || relative.length > 200 || Object.keys(files).length >= 256 || (bytes += stat.size) > 1048576)
    throw Error("Invalid file or package limit exceeded: " + relative);
  const text = decoder.decode(readFileSync(path));
  if (text.includes("\0")) throw Error("Expected UTF-8 text: " + relative);
  files[relative] = text;
}
visit("");
if (!files["extension.toml"]) throw Error("Missing extension.toml");
const json = JSON.stringify({ name, files });
if (Buffer.byteLength(json) > 1500000) throw Error("JSON package too large");
writeFileSync(output, json, { flag: "wx" });
console.log(name, Object.keys(files).length, "files,", bytes, "bytes");
