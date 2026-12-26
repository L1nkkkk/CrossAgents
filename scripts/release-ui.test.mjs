import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { publishUi, releaseUi } from "./release-ui.mjs";
import { makePackage, rehearsalKeys } from "./ui-package.mjs";
import { verifyManifest } from "./release-signing.mjs";

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), "ca-ui-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("UI publishing refuses installer flags, zero, and noncanonical or oversized revisions", () => {
  for (const arg of ["--gui-only", "--hub-only", "0", "01", "3.2.1", "4294967296"]) {
    assert.throws(() => releaseUi(["--ui-only", "--dry-run", arg]), /用法/);
  }
});

test("only Tauri assets are packaged and rehearsal signatures are not production signatures", (t) => {
  const dir = tmp(t);
  const keys = rehearsalKeys();
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "assets", "app.js"), "test");
  writeFileSync(join(dir, "index.html"), "<head></head>");
  assert.throws(() => makePackage(dir, "1.2.3", 9, keys), /Tauri/);
  writeFileSync(join(dir, "index.html"), '<head><!-- Content-Security-Policy ipc: http://ipc.localhost --><script src="./assets/app.js"></script></head>');
  const { archive, descriptor } = makePackage(dir, "1.2.3", 9, keys);
  const files = new Map(JSON.parse(gunzipSync(archive)));
  assert.match(Buffer.from(files.get("index.html"), "base64").toString(), /crossagents-ui" content="9"/);
  const { payload, signature } = JSON.parse(descriptor);
  assert.throws(() => verifyManifest(Buffer.from(payload, "base64"), signature), /Invalid release signature/);
  writeFileSync(join(dir, "debug.log"), "must never ship");
  assert.throws(() => makePackage(dir, "1.2.3", 9, keys), /不支持/);
});

for (const exists of [false, true]) {
  test("UI channel isolates stable releases and checks uploaded bytes, existing=" + exists, (t) => {
    const dir = tmp(t);
    const names = ["ui-3.caui", "ui.json"];
    for (const name of names) writeFileSync(join(dir, name), name);
    const calls = [];
    const gh = (op, ...args) => {
      calls.push([op, ...args]);
      if (op === "list") return JSON.stringify(exists ? [{ tagName: "ui-v1.2.3", isPrerelease: true }] : []);
      assert.equal(args[0], "ui-v1.2.3");
      if (op === "view") return JSON.stringify({ assets: [{ name: "ui-2.caui" }] });
      if (op === "download") {
        const dest = args.at(-1);
        mkdirSync(dest);
        for (const name of names) copyFileSync(join(dir, name), join(dest, name));
      }
    };
    publishUi(gh, dir, "1.2.3", 3);
    assert.equal(calls.at(-1)[0], "download");
    if (exists) {
      assert.deepEqual(calls.filter(([op]) => op === "upload").map((args) => args.slice(2)),
        [[join(dir, "ui-3.caui")], [join(dir, "ui.json"), "--clobber"]]);
      assert.throws(() => publishUi(gh, dir, "1.2.3", 2), /更高/);
    } else {
      const create = calls.find(([op]) => op === "create");
      assert.ok(create.includes("--prerelease") && create.includes("--latest=false"));
    }
  });
}
