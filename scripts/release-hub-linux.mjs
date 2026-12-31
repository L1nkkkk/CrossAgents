// Hub-only releases can include native Linux builds without publishing desktop installers.
// Fetch an authenticated Actions artifact from the exact reviewed Rust source tree.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const source = "L1nkkkk/CrossAgents";
const workflow = ".github/workflows/hub-linux.yml";
const sha = data => createHash("sha256").update(data).digest("hex");

export function checkRun(run, version, git) {
  if (run.status !== "completed" || run.conclusion !== "success" || run.event !== "push" ||
      run.path !== workflow || run.head_repository?.full_name !== source ||
      run.head_branch !== "build/hub-v" + version || !/^[a-f0-9]{40}$/.test(run.head_sha)) {
    throw Error("Linux Hub 构建未成功或来源、分支不匹配");
  }
  git(["merge-base", "--is-ancestor", run.head_sha, "HEAD"]);
  const changes = git(["diff", "--name-only", run.head_sha, "HEAD", "--",
    "crates", ".cargo", "Cargo.toml", "Cargo.lock", "rust-toolchain*", workflow]);
  if (changes) throw Error("Linux Hub 构建以后 Rust 源码或构建配置已变化\n" + changes);
}

export function linuxArtifact(bytes, arch, hashes, sources) {
  const machine = { x86_64: 62, aarch64: 183 }[arch];
  if (!machine || bytes.length < 64 || bytes.readUInt32BE(0) !== 0x7f454c46 ||
      bytes[4] !== 2 || bytes[5] !== 1 || bytes.readUInt16LE(18) !== machine) {
    throw Error("Linux Hub 架构不匹配 " + arch);
  }
  const expected = sources.map(([name, content]) =>
    sha(content.replaceAll("\r\n", "\n")) + "  " + name).join("\n");
  if (hashes.trim() !== expected) throw Error("Linux 和 Windows 的 Hub 版本或依赖不一致");
  return { sha256: sha(bytes), size: bytes.length };
}

export function getLinuxHub(runId, version, git, env) {
  if (!/^[1-9][0-9]*$/.test(runId)) throw Error("Invalid Linux Hub run ID");
  const gh = args => execFileSync("gh", args, { cwd: root, env, encoding: "utf8" });
  const run = JSON.parse(gh(["api", "repos/" + source + "/actions/runs/" + runId]));
  checkRun(run, version, git);
  const dir = mkdtempSync(join(tmpdir(), "crossagents-linux-hub-"));
  const files = [];
  for (const arch of ["x86_64", "aarch64"]) {
    const dest = join(dir, arch);
    gh(["run", "download", runId, "--repo", source, "--name", "hub-linux-" + arch, "--dir", dest]);
    const platform = "linux-" + arch;
    const name = "crossagents-hub-" + version + "-" + platform;
    const path = join(dest, name);
    const hashes = readFileSync(join(dest, "sources-" + arch + ".sha256"), "utf8");
    files.push({ platform, arch, name, path, hashes });
  }
  return () => {
    const sources = ["Cargo.lock", "crates/hub/Cargo.toml"].map(name =>
      [name, readFileSync(join(root, name), "utf8")]);
    return files.map(({ platform, arch, name, path, hashes }) => ({
      platform, name, path, ...linuxArtifact(readFileSync(path), arch, hashes, sources),
    }));
  };
}
