import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { checkRun, linuxArtifact } from "./release-hub-linux.mjs";

test("prebuilt Hub must match the trusted workflow, version and Rust sources", () => {
  const run = { status: "completed", conclusion: "success", event: "push",
    path: ".github/workflows/hub-linux.yml", head_repository: { full_name: "L1nkkkk/CrossAgents" },
    head_branch: "build/hub-v1.0.0", head_sha: "a".repeat(40) };
  checkRun(run, "1.0.0", () => "");
  for (const edit of [{ conclusion: "failure" }, { event: "pull_request" }, { path: "other" },
    { head_branch: "build/hub-v1.0.1" }, { head_repository: null }]) {
    assert.throws(() => checkRun({ ...run, ...edit }, "1.0.0", () => ""));
  }
  assert.throws(() => checkRun(run, "1.0.0", () => "crates/hub/src/api.rs"));
});

test("reject mismatched ELF and lockfiles, allow Windows checkout line endings", () => {
  const elf = Buffer.alloc(64);
  elf.writeUInt32BE(0x7f454c46); elf[4] = 2; elf[5] = 1; elf.writeUInt16LE(62, 18);
  const hashes = createHash("sha256").update("x\n").digest("hex") + "  Cargo.lock\n";
  const sources = [["Cargo.lock", "x\r\n"]];
  assert.equal(linuxArtifact(elf, "x86_64", hashes, sources).size, 64);
  assert.throws(() => linuxArtifact(elf, "aarch64", hashes, sources));
  assert.throws(() => linuxArtifact(elf, "x86_64", "wrong", sources));
  elf.writeUInt16LE(183, 18);
  assert.equal(linuxArtifact(elf, "aarch64", hashes, sources).sha256.length, 64);
});
