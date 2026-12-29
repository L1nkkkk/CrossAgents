import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const guiDir = new URL("..", import.meta.url);
const repoDir = new URL("../../..", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", guiDir), "utf8"));
const tauriConf = JSON.parse(readFileSync(new URL("src-tauri/tauri.conf.json", guiDir), "utf8"));
const tauriBundleConf = JSON.parse(readFileSync(new URL("src-tauri/tauri.bundle.conf.json", guiDir), "utf8"));
const routes = JSON.parse(readFileSync(new URL("shared/hub-routes.json", guiDir), "utf8"));
const cargoToml = readFileSync(new URL("Cargo.toml", repoDir), "utf8");
const hooks = fileURLToPath(new URL("src-tauri/" + tauriBundleConf.bundle.windows.nsis.installerHooks, guiDir));

test("Tauri is the sole desktop shell and Electron is removed", () => {
  assert.equal(existsSync(new URL("electron", guiDir)), false);
  assert.equal(pkg.main, undefined);
  assert.equal(pkg.build, undefined);
  for (const dep of ["electron", "electron-builder", "electron-updater"]) {
    assert.equal(pkg.dependencies?.[dep], undefined, `unexpected dependency: ${dep}`);
    assert.equal(pkg.devDependencies?.[dep], undefined, `unexpected devDependency: ${dep}`);
  }
  assert.equal(tauriConf.version, "../package.json");
  assert.equal(tauriConf.build.frontendDist, "../dist-tauri");
  assert.equal(tauriBundleConf.bundle.active, true);
  assert.deepEqual(tauriBundleConf.bundle.targets, ["nsis", "app", "dmg"]);
  assert.deepEqual(tauriBundleConf.bundle.externalBin, ["binaries/crossagents", "binaries/crossagents-link", "binaries/crossagents-hub"]);
  assert.ok(existsSync(hooks));
});

const makensis = join(process.env.LOCALAPPDATA ?? "", "tauri", "NSIS", "makensis.exe");
test("NSIS can upgrade live sidecars and cancellation leaves their contents intact", {
  skip: process.platform !== "win32" || !existsSync(makensis),
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ca-nsis-"));
  const dir = join(root, "安装 path");
  mkdirSync(dir);
  const files = tauriBundleConf.bundle.externalBin.map(bin => bin.split("/").pop() + ".exe");
  const children = [];
  const stopChildren = async () => {
    await Promise.all(children.map(async child => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const done = once(child, "exit");
        child.stdin.end("exit\r\n");
        await done;
      }
    }));
  };
  t.after(async () => {
    await stopChildren();
    rmSync(root, { recursive: true, maxRetries: 5 });
  });
  // Compile the actual hook with Tauri's NSIS. No registry, shortcuts or real install directory.
  copyFileSync(hooks, join(root, "hooks.nsh"));
  const shell = join(process.env.SystemRoot, "System32", "cmd.exe");
  copyFileSync(shell, join(root, "shell.exe"));
  mkdirSync(join(root, "binaries"));
  const hash = createHash("sha256").update("new").digest("hex");
  writeFileSync(join(root, "binaries", "sidecar-hashes.nsh"),
    files.map(file => `!define CA_HASH_${file.slice(0, -4)} "${hash}"`).join("\n") + "\n");
  writeFileSync(join(root, "payload"), "new");
  writeFileSync(join(root, "probe.nsi"), [
    "Unicode true", "RequestExecutionLevel user", "SilentInstall silent", 'OutFile "probe.exe"',
    '!define MAINBINARYSRCPATH "shell.exe"', '!define MAINBINARYNAME "desktop"',
    '!include "LogicLib.nsh"', '!include "hooks.nsh"', "Section", 'StrCpy $INSTDIR "$EXEDIR\\安装 path"', "SetOutPath $INSTDIR",
    "!insertmacro NSIS_HOOK_PREINSTALL", 'IfFileExists "$INSTDIR\\cancel" done',
    'IfFileExists "$INSTDIR\\check-only" verify', 'File "/oname=desktop.exe" "shell.exe"',
    ...files.map(file => `File "/oname=${file}" "payload"`),
    "verify:", "!insertmacro NSIS_HOOK_POSTINSTALL", "done:", "SectionEnd",
  ].join("\n"));
  const run = (exe, args) => execFileSync(exe, args, { cwd: root, windowsHide: true, timeout: 15000 });
  run(makensis, ["/V2", "/INPUTCHARSET", "UTF8", "probe.nsi"]);
  const install = () => run(join(root, "probe.exe"), []);
  install();
  for (const file of files) {
    const path = join(dir, file);
    assert.equal(readFileSync(path, "utf8"), "new");
    copyFileSync(shell, path);
    const child = spawn(path, ["/D", "/Q"], { windowsHide: true, cwd: dir });
    children.push(child);
    await once(child, "spawn");
  }
  writeFileSync(join(dir, "cancel"), "");
  install();
  for (const file of files) assert.deepEqual(readFileSync(join(dir, file)), readFileSync(shell));
  rmSync(join(dir, "cancel"));
  install();
  for (const file of files) assert.equal(readFileSync(join(dir, file), "utf8"), "new");
  for (const child of children) assert.equal(child.exitCode, null);
  assert.equal(readdirSync(dir).filter(name => name.endsWith(".crossagents-old")).length, files.length);
  await stopChildren();
  install();
  assert.deepEqual(readdirSync(dir).sort(), [...files, "desktop.exe"].sort());
  writeFileSync(join(dir, "check-only"), "");
  for (const file of [...files, "desktop.exe"]) {
    const path = join(dir, file);
    const original = readFileSync(path);
    writeFileSync(path, "old");
    assert.throws(install, err => err.status === 2, file);
    writeFileSync(path, original);
  }
});

test("the desktop and the CLI it ships are one version, the Hub has its own", () => {
  const workspaceVersion = /\[workspace\.package\][^[]*?\nversion\s*=\s*"([^"]+)"/.exec(cargoToml)?.[1];
  assert.ok(workspaceVersion, "missing [workspace.package].version in Cargo.toml");
  assert.equal(pkg.version, workspaceVersion, "the desktop and the CLI ship as one version");
  const hubToml = readFileSync(new URL("crates/hub/Cargo.toml", repoDir), "utf8");
  const hubVersion = /^version\s*=\s*"([^"]+)"/m.exec(hubToml)?.[1];
  assert.ok(hubVersion, "missing version in crates/hub/Cargo.toml");
  // Released apart from the desktop, so it only has to be well-formed.
  for (const version of [pkg.version, hubVersion]) assert.match(version, /^\d+\.\d+\.\d+$/);
});

test("shared desktop Hub route allowlist validates cleanly and blocks sensitive routes", () => {
  assert.ok(Array.isArray(routes) && routes.length > 0);
  const compiled = routes.map((r) => {
    assert.ok(typeof r.method === "string" && r.method.length > 0);
    assert.ok(typeof r.path === "string" && r.path.startsWith("^/v1/"));
    return { method: r.method, re: new RegExp(r.path) };
  });
  const allowed = (method, path) => compiled.some((r) => r.method === method && r.re.test(path));

  assert.ok(allowed("POST", "/v1/agents"));
  assert.ok(allowed("POST", "/v1/browser/requests/abc/claim"));
  assert.ok(allowed("POST", "/v1/browser/requests/abc/result"));
  // Qoder CN sign-in: started and cancelled from the desktop on the hub machine.
  assert.ok(allowed("POST", "/v1/accounts/cn-work/login"));
  assert.ok(allowed("DELETE", "/v1/accounts/cn-work/login"));
  for (const action of ["merge", "split"]) {
    const path = `/v1/accounts/groups/${action}`;
    assert.ok(allowed("POST", path));
    assert.ok(!allowed("GET", path));
    assert.ok(!allowed("POST", `${path}/other`));
  }
  // Remote Hub self-update.
  assert.ok(allowed("GET", "/v1/hub/update"));
  assert.ok(allowed("POST", "/v1/hub/update/check"));
  assert.ok(allowed("POST", "/v1/hub/update/apply"));
  assert.ok(!allowed("POST", "/v1/hub/update"));
  const vendorRollback = "/v1/vendor-sources/rollback";
  assert.ok(allowed("POST", vendorRollback));
  assert.ok(!allowed("GET", vendorRollback));
  assert.ok(!allowed("POST", `${vendorRollback}-all`));
  assert.ok(!allowed("POST", `${vendorRollback}/other`));
  assert.deepEqual(routes.filter((r) => r.method === "POST" && new RegExp(r.path).test(vendorRollback))
    .map((r) => r.level), ["admin"]);
  assert.ok(!allowed("GET", "/v1/browser/requests/abc/claim"));
  assert.ok(!allowed("POST", "/v1/browser/requests"));
  assert.ok(!allowed("POST", "/v1/shutdown"));
  assert.ok(!allowed("GET", "/v1/events"));
  assert.ok(!allowed("GET", "/v1/agents/one/token"));
});
