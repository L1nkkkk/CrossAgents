// Invoked only by the isolated HTTP test. Record just the selected ID, never
// the session environment, permission tokens, or other request parameters.
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv[2] === "account") {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const { op, account } = JSON.parse(input);
  if (op === "models" && account.id === "empty" && existsSync(account.home + "/offline")) {
    process.exit(1);
  }
  if (op === "status" && existsSync(account.home + "/hold-status")) {
    appendFileSync(account.home + "/status-started", "1");
    while (existsSync(account.home + "/hold-status"))
      await new Promise(resolve => setTimeout(resolve, 20));
  }
  if (op === "status" && existsSync(account.home + "/status-error")) process.exit(1);
  const replies = {
    status: existsSync(account.home + "/no-bit") ? {} : { logged_in: !existsSync(account.home + "/out") },
    models: account.id === "empty" && !existsSync(account.home + "/new-login") ? { models: [], models_known: true } : [
      { id: "demo-a", efforts: ["high", "low"], aliases: ["untrusted"] },
      { id: "demo-b" },
    ],
    agent_env: {},
    sessions: [],
  };
  process.stdout.write(JSON.stringify(replies[op] ?? {}));
} else {
  let seq = 0;
  const send = frame => process.stdout.write(JSON.stringify(frame) + "\n");
  send({
    t: "register", epoch: String(process.pid), protocol: { major: 1, minor: 0 },
    plugins: [{
      name: "codex", installed: true, version: "1.0.0", driver: "driver-rpc",
      models: ["demo-a", "demo-b"], efforts_by_model: { "demo-a": ["high"], "demo-b": ["medium"] },
      capabilities: { set_model: true, streaming: true },
    }],
  });
  for await (const line of createInterface({ input: process.stdin })) {
    const { t, id, op } = JSON.parse(line);
    if (t !== "call") continue;
    let reply = { t: "unit" };
    if (op.op === "cli_status") {
      reply = { t: "cli_status", status: { located: { argv: ["node"], path: process.execPath, source: "path", version: "1.0.0" } } };
    }
    if (op.op === "open" || op.op === "set_model") {
      const model = op.op === "open" ? op.spec.agent.model : op.model;
      appendFileSync(process.argv[2], [process.pid, op.op, model].join(" ") + "\n");
    }
    if (op.op === "open") {
      send({ t: "event", seq: ++seq, session: "one", event: { kind: { t: "started", session_id: "rpc1" } } });
      reply = { t: "session", session: { handle: "one", session_id: "rpc1" } };
    }
    send({ t: "return", seq: ++seq, id, result: { t: "ok", reply } });
  }
}
