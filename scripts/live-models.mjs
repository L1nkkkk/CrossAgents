// Invoked by the ignored Hub test. Only pass the fresh test binary and mock.
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { join, basename } from "node:path";
import { execFileSync } from "node:child_process";
import { rehearseModels } from "./codex-overlay.mjs";

const [test, mock] = process.argv.slice(2);
const root = rehearseModels();
try {
  const cli = join(root, basename(mock));
  copyFileSync(mock, cli);
  for (const phase of ["switch", "restart"]) {
    execFileSync(test, ["::live_models::isolated_model_child", "--ignored", "--nocapture"], {
      cwd: root, stdio: "inherit", timeout: 150_000,
      env: {
        SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
        HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
        TMP: root, TEMP: root, TMPDIR: root, PATH: root, NO_PROXY: "*",
        CROSSAGENTS_HOME: join(root, "empty"), CODEX_HOME: join(root, "empty-codex"),
        LIVE_PHASE: phase, LIVE_MOCK: cli,
      },
    });
    if (!existsSync(join(root, phase + ".ok"))) throw Error("missing child result");
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 });
}
