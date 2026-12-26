import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TAURI_UPDATE_PUBKEY, verifyManifest } from "./release-signing.mjs";
import { archiveName, channel, makePackage, rehearsalKeys } from "./ui-package.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const gui = join(root, "apps/gui");
const repo = "L1nkkkk/CrossAgents-releases";
const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, encoding: "utf8" }).trim();
const git = (...args) => run("git", args);
const gh = (...args) => run("gh", ["release", ...args, "--repo", repo]);
const read = (path) => readFileSync(path, "utf8").trim();

export function releaseUi(args) {
  const dry = args.includes("--dry-run");
  const rest = args.filter((arg) => arg !== "--dry-run" && arg !== "--ui-only");
  if (rest.length !== 1 || !/^[1-9]\d{0,9}$/.test(rest[0]) || Number(rest[0]) > 0xffffffff) {
    throw Error("用法：node scripts/release.mjs --ui-only <递增整数> [--dry-run]");
  }
  const revision = Number(rest[0]);
  const shell = JSON.parse(read(join(gui, "package.json"))).version;
  const name = archiveName(revision);
  const dir = mkdtempSync(join(tmpdir(), "crossagents-ui-"));
  const dist = join(dir, "dist");
  const head = git("rev-parse", "HEAD");
  const assertClean = () => {
    if (git("branch", "--show-current") !== "main" || git("status", "--porcelain") || git("rev-parse", "HEAD") !== head) {
      throw Error("请先将功能改动提交到 main，并保持工作区干净");
    }
  };
  if (!dry) {
    assertClean();
    const baseline = git("tag", "--list", "v" + shell, "gui-v" + shell).split(/\r?\n/).find(Boolean);
    if (!baseline) throw Error("未找到对应的桌面发布标签，请先发桌面版");
    git("merge-base", "--is-ancestor", baseline, head);
    const changes = git("diff", "--name-only", baseline, head, "--", "apps/gui/src-tauri", "apps/gui/shared",
      "apps/gui/src/tauriBridge.ts", "apps/gui/src/bridge.d.ts", "apps/gui/vite.config.ts", "apps/gui/index.html");
    if (changes) throw Error("桌面壳、桥接接口或加载策略已变化，需先发桌面版\n" + changes);
  }
  // Use local JS tools directly on every OS. Do not chain through the Tauri bundle script.
  const node = (...args) => execFileSync(process.execPath, args, {
    cwd: gui, stdio: "inherit", env: { ...process.env, VITE_MOCK: "0", TAURI_SIGNING_PRIVATE_KEY: "", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "" },
  });
  node("node_modules/typescript/bin/tsc", "--noEmit");
  node("--test", "src/lib/*.test.ts", "src/extensions/*.test.ts", "scripts/packaging.test.mjs", "../../scripts/release-ui.test.mjs");
  node("node_modules/vite/bin/vite.js", "build", "--mode", "tauri", "--outDir", dist);
  const keys = dry ? rehearsalKeys() : {
    pub: TAURI_UPDATE_PUBKEY,
    secret: process.env.TAURI_SIGNING_PRIVATE_KEY || read(join(homedir(), ".tauri", "crossagents.key")),
  };
  const { archive, descriptor } = makePackage(dist, shell, revision, keys);
  const upload = join(dir, name);
  const index = join(dir, "ui.json");
  writeFileSync(upload, archive);
  writeFileSync(index, descriptor);
  console.log("UI", shell, revision, archive.length, "bytes", dir);
  if (dry) {
    writeFileSync(join(dir, "test.pub"), keys.pub);
    console.log("仅本地演练，临时签名不被桌面正式版接受");
    return;
  }
  assertClean();
  const signed = JSON.parse(descriptor);
  verifyManifest(Buffer.from(signed.payload, "base64"), signed.signature);
  publishUi(gh, dir, shell, revision);
  console.log("已核对", channel(shell), name, head);
}

export function publishUi(gh, dir, shell, revision) {
  const tag = channel(shell);
  const name = archiveName(revision);
  const upload = join(dir, name);
  const index = join(dir, "ui.json");
  // A per-shell prerelease leaves releases/latest (desktop and Hub) untouched.
  const tags = JSON.parse(gh("list", "--limit", "1000", "--json", "tagName,isPrerelease,isDraft"));
  const current = tags.find((t) => t.tagName === tag);
  if (!current) {
    gh("create", tag, upload, index, "--prerelease", "--latest=false", "--title", "CrossAgents UI " + shell,
      "--notes", "Independent UI updates for CrossAgents Desktop " + shell + ".");
  } else {
    if (current.isDraft || !current.isPrerelease) throw Error("界面通道必须为已公开的预发布版本");
    const assets = JSON.parse(gh("view", tag, "--json", "assets")).assets;
    if (assets.some((a) => /^ui-\d+\.caui$/.test(a.name) && Number(a.name.slice(3, -5)) >= revision)) {
      throw Error("请使用更高的界面版本号");
    }
    gh("upload", tag, upload);
    gh("upload", tag, index, "--clobber");
  }
  const check = join(dir, "published");
  gh("download", tag, "--pattern", "ui.json", "--pattern", name, "--dir", check);
  for (const file of [name, "ui.json"]) {
    if (!existsSync(join(check, file)) || !readFileSync(join(check, file)).equals(readFileSync(join(dir, file)))) throw Error("发布核对失败 " + file);
  }
}
