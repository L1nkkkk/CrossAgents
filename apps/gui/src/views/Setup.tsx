// "接入 Codex": the GUI version of `crossagents setup codex` (crates/cli/src/cmd/setup.rs).
// Environment → account → login → status → models → agents → test.

import { useEffect, useState, type ReactNode } from "react";
import type { Account } from "@bindings/Account";
import type { AccountStatus } from "@bindings/AccountStatus";
import type { Agent } from "@bindings/Agent";
import type { ModelInfo } from "@bindings/ModelInfo";
import type { Role } from "@bindings/Role";
import { api, errorText } from "../api";
import { AccountStatusCard, accountTitle, useAccounts } from "../accounts";
import { ErrorBox, Field } from "../components";
import { LoginPanel } from "./Login";

const PROVIDER = "codex";
const STEPS = ["环境", "账号", "登录", "状态", "模型", "Agents", "试连"] as const;

type Created = { name: string; role: Role; model: string | null; kept: boolean };

export function SetupView() {
  const [step, setStep] = useState(0);
  const [account, setAccount] = useState<Account>();
  const [status, setStatus] = useState<AccountStatus>();
  const [models, setModels] = useState({ planner: "", worker: "" });
  const [agents, setAgents] = useState<Created[]>();
  const next = () => setStep((s) => s + 1);

  return (
    <div className="setup">
      <p className="crumbs">
        <a href="#/accounts">账号</a> /
      </p>
      <header className="page-header">
        <h1>接入 Codex</h1>
      </header>
      <ol className="steps">
        {STEPS.map((title, i) => (
          <li key={title} className={i === step ? "current" : i < step ? "done" : ""}>
            <span className="step-no">{i < step ? "✓" : i + 1}</span>
            {title}
          </li>
        ))}
      </ol>
      {step === 0 && <EnvironmentStep onNext={next} />}
      {step === 1 && (
        <AccountStep
          onNext={(a) => {
            setAccount(a);
            next();
          }}
        />
      )}
      {step === 2 && account && (
        <LoginStep
          account={account}
          onNext={(s) => {
            setStatus(s);
            next();
          }}
        />
      )}
      {step === 3 && account && status && <StatusStep account={account} initial={status} onNext={next} />}
      {step === 4 && account && (
        <ModelsStep
          account={account}
          onNext={(m) => {
            setModels(m);
            next();
          }}
        />
      )}
      {step === 5 && account && (
        <AgentsStep
          account={account}
          models={models}
          onNext={(created) => {
            setAgents(created);
            next();
          }}
        />
      )}
      {step === 6 && account && agents && <TestStep account={account} agents={agents} />}
      {step > 0 && step < 6 && (
        <button className="link-button" onClick={() => setStep((s) => s - 1)}>
          ← 上一步
        </button>
      )}
    </div>
  );
}

function StepCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="card form step-card">
      <h3>{title}</h3>
      {children}
    </div>
  );
}

function EnvironmentStep({ onNext }: { onNext: () => void }) {
  return (
    <StepCard title="1. 环境">
      <p>
        CrossAgents 通过 <code>npx</code> 运行 Codex 的 ACP 适配器和登录工具，所以 <strong>hub 所在的电脑需要安装 Node.js</strong>
        （<code>npx</code> 在 PATH 上）。适配器在第一次使用时自动下载。
      </p>
      <p className="muted small">
        Codex 的登录信息保存在账号目录里（默认账号就是你现有的 <code>~/.codex</code>）。令牌只在 hub 进程内使用，这个界面看不到。
      </p>
      <div className="row">
        <button className="primary" onClick={onNext}>
          继续
        </button>
      </div>
    </StepCard>
  );
}

type Choice = { kind: "existing"; id: string } | { kind: "import" } | { kind: "new" };

function AccountStep({ onNext }: { onNext: (account: Account) => void }) {
  const accounts = useAccounts();
  const codex = (accounts.data ?? []).filter((a) => a.provider === PROVIDER);
  const [choice, setChoice] = useState<Choice>();
  const [id, setId] = useState("");
  const [label, setLabel] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  // Default: the first existing account, else importing ~/.codex.
  const current: Choice | undefined = choice ?? (accounts.data ? (codex[0] ? { kind: "existing", id: codex[0].id } : { kind: "import" }) : undefined);
  const taken = new Set((accounts.data ?? []).map((a) => a.id));
  const suggested = ["codex-main", "codex-work", "codex-2", "codex-3"].find((n) => !taken.has(n)) ?? "";
  const newId = id.trim() || suggested;

  async function submit() {
    if (!current) return;
    if (current.kind === "existing") {
      const account = codex.find((a) => a.id === current.id);
      if (account) onNext(account);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const account = await api.createAccount({
        id: newId,
        provider: PROVIDER,
        label: label.trim() || null,
        home: null,
        import_default: current.kind === "import",
      });
      onNext(account);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const radio = (value: Choice, body: ReactNode) => {
    const checked =
      current?.kind === value.kind && (value.kind !== "existing" || (current.kind === "existing" && current.id === value.id));
    return (
      <label className={`choice ${checked ? "checked" : ""}`}>
        <input type="radio" name="account" checked={checked} onChange={() => setChoice(value)} />
        <div>{body}</div>
      </label>
    );
  };

  return (
    <StepCard title="2. 账号">
      <ErrorBox error={accounts.error} />
      {codex.map((a) =>
        radio(
          { kind: "existing", id: a.id },
          <>
            <strong>使用已有账号 {accountTitle(a)}</strong>
            <div className="muted small">
              <code>{a.home}</code>
            </div>
          </>,
        ),
      )}
      {radio(
        { kind: "import" },
        <>
          <strong>导入本机现有的 Codex 登录</strong>
          <div className="muted small">
            使用 hub 所在电脑的默认目录（<code>CODEX_HOME</code>，未设置时为 <code>~/.codex</code>）。已经用 Codex 登录过的话，选这个不用重新登录。
          </div>
        </>,
      )}
      {radio(
        { kind: "new" },
        <>
          <strong>新建一个账号</strong>
          <div className="muted small">放在 CrossAgents 目录下的独立目录里，与其他账号互不影响；下一步登录。</div>
        </>,
      )}
      {current && current.kind !== "existing" && (
        <div className="row">
          <Field label="账号名（字母、数字、- 和 _）">
            <input value={id} onChange={(e) => setId(e.target.value)} placeholder={suggested} />
          </Field>
          <Field label="显示名（可选）">
            <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={newId} />
          </Field>
        </div>
      )}
      <ErrorBox error={error} />
      <div className="row">
        <button className="primary" disabled={busy || !current || (current.kind !== "existing" && !newId)} onClick={submit}>
          {current?.kind === "existing" ? "使用这个账号" : "添加账号"}
        </button>
      </div>
    </StepCard>
  );
}

function LoginStep({ account, onNext }: { account: Account; onNext: (status: AccountStatus) => void }) {
  const [status, setStatus] = useState<AccountStatus>();
  const [error, setError] = useState<string>();
  const [logging, setLogging] = useState(false);
  const [checks, setChecks] = useState(0);

  useEffect(() => {
    let live = true;
    setError(undefined);
    api.accountStatus(account.id).then(
      (s) => live && setStatus(s),
      (err) => live && setError(errorText(err)),
    );
    return () => {
      live = false;
    };
  }, [account.id, checks]);

  return (
    <StepCard title="3. 登录">
      <ErrorBox error={error} />
      {!status && !error && <p className="muted">检查登录状态…</p>}
      {status?.logged_in && (
        <>
          <p className="pass">
            {account.id} 已登录{status.email ? `（${status.email}）` : ""}。
          </p>
          <div className="row">
            <button className="primary" onClick={() => onNext(status)}>
              继续
            </button>
            <button onClick={() => setLogging(true)}>换个账号重新登录</button>
          </div>
        </>
      )}
      {status && !status.logged_in && !logging && (
        <>
          <p>
            {account.id} 还没有登录。点「登录」后 hub 会运行 Codex 的官方登录工具，并在浏览器中打开 ChatGPT 登录页面；CrossAgents 不接触你的密码。
          </p>
          <div className="row">
            <button className="primary" onClick={() => setLogging(true)}>
              登录
            </button>
            <button onClick={() => setChecks((n) => n + 1)}>重新检查</button>
          </div>
        </>
      )}
      {logging && (
        <LoginPanel
          id={account.id}
          onFinished={() => {
            setLogging(false);
            setChecks((n) => n + 1);
          }}
          onClose={() => {
            setLogging(false);
            setChecks((n) => n + 1);
          }}
        />
      )}
    </StepCard>
  );
}

function StatusStep({ account, initial, onNext }: { account: Account; initial: AccountStatus; onNext: () => void }) {
  const [status, setStatus] = useState(initial);
  const [error, setError] = useState<string>();
  async function refresh() {
    setError(undefined);
    try {
      setStatus(await api.accountStatus(account.id));
    } catch (err) {
      setError(errorText(err));
    }
  }
  return (
    <StepCard title="4. 状态">
      <AccountStatusCard status={status} />
      <ErrorBox error={error} />
      <div className="row">
        <button className="primary" onClick={onNext}>
          继续
        </button>
        <button onClick={refresh}>刷新</button>
      </div>
    </StepCard>
  );
}

function ModelSelect({ models, value, onChange }: { models: ModelInfo[]; value: string; onChange: (v: string) => void }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      {models.map((m) => (
        <option key={m.id} value={m.id}>
          {m.name && m.name !== m.id ? `${m.name}（${m.id}）` : m.id}
          {m.context_window ? ` · ${Math.round(m.context_window / 1000)}K 上下文` : ""}
        </option>
      ))}
    </select>
  );
}

function ModelsStep({ account, onNext }: { account: Account; onNext: (m: { planner: string; worker: string }) => void }) {
  const [models, setModels] = useState<ModelInfo[]>();
  const [error, setError] = useState<string>();
  const [planner, setPlanner] = useState("");
  const [worker, setWorker] = useState("");

  useEffect(() => {
    api.accountModels(account.id).then(
      (list) => {
        setModels(list);
        // Best first: the planner gets the strongest, workers the cheapest.
        setPlanner(list[0]?.id ?? "");
        setWorker(list[list.length - 1]?.id ?? "");
      },
      (err) => setError(errorText(err)),
    );
  }, [account.id]);

  return (
    <StepCard title="5. 模型">
      <ErrorBox error={error} />
      {!models && !error && <p className="muted">读取可用模型…</p>}
      {models && models.length === 0 && (
        <p className="muted">还没有模型列表（Codex 运行过一次后才有）。可以手填模型名，留空则用 Codex 的默认模型，以后也能改。</p>
      )}
      {models && (
        <>
          <p className="muted small">建议：Planner 用最强的模型，Worker 用快而便宜的模型。</p>
          <div className="row">
            <Field label="Planner 模型">
              {models.length ? (
                <ModelSelect models={models} value={planner} onChange={setPlanner} />
              ) : (
                <input value={planner} onChange={(e) => setPlanner(e.target.value)} placeholder="默认模型" />
              )}
            </Field>
            <Field label="Worker 模型">
              {models.length ? (
                <ModelSelect models={models} value={worker} onChange={setWorker} />
              ) : (
                <input value={worker} onChange={(e) => setWorker(e.target.value)} placeholder="默认模型" />
              )}
            </Field>
          </div>
          {models.some((m) => m.description) && (
            <ul className="plain muted small">
              {models
                .filter((m) => m.description)
                .map((m) => (
                  <li key={m.id}>
                    <code>{m.id}</code>：{m.description}
                  </li>
                ))}
            </ul>
          )}
          <div className="row">
            <button className="primary" onClick={() => onNext({ planner: planner.trim(), worker: worker.trim() })}>
              继续
            </button>
          </div>
        </>
      )}
    </StepCard>
  );
}

function AgentsStep({
  account,
  models,
  onNext,
}: {
  account: Account;
  models: { planner: string; worker: string };
  onNext: (created: Created[]) => void;
}) {
  const [cwd, setCwd] = useState("");
  const [existing, setExisting] = useState<Agent[]>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const plan: { name: string; role: Role; model: string }[] = [
    { name: `${account.id}-planner`, role: "planner", model: models.planner },
    { name: `${account.id}-worker`, role: "worker", model: models.worker },
  ];

  useEffect(() => {
    api.listAgents().then(
      (r) => setExisting(r.agents),
      (err) => setError(errorText(err)),
    );
  }, []);
  const find = (name: string) => existing?.find((a) => a.name === name);
  const needCwd = plan.some((p) => !find(p.name));

  async function create() {
    setBusy(true);
    setError(undefined);
    const done: Created[] = [];
    try {
      for (const p of plan) {
        const old = find(p.name);
        if (old) {
          done.push({ name: old.name, role: old.role, model: old.model, kept: true });
          continue;
        }
        const agent = await api.createAgent({
          name: p.name,
          plugin: PROVIDER,
          driver: null,
          model: p.model || null,
          role: p.role,
          cwd: cwd.trim(),
          config: { account: account.id },
        });
        done.push({ name: agent.name, role: agent.role, model: agent.model, kept: false });
      }
      onNext(done);
    } catch (err) {
      setError(errorText(err));
      // Some may exist now; show them as kept on the next try.
      api.listAgents().then((r) => setExisting(r.agents), () => {});
    } finally {
      setBusy(false);
    }
  }

  return (
    <StepCard title="6. Agents">
      <p>将创建两个绑定到 {account.id} 的 Codex agent：</p>
      <table className="table">
        <thead>
          <tr>
            <th>名字</th>
            <th>角色</th>
            <th>模型</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {plan.map((p) => {
            const old = find(p.name);
            return (
              <tr key={p.name}>
                <td>
                  <code>{p.name}</code>
                </td>
                <td>{p.role}</td>
                <td>{old ? (old.model ?? "默认模型") : p.model || "默认模型"}</td>
                <td className="muted small">{old ? "已存在，保留不改" : "新建"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {needCwd && (
        <Field label="项目目录（agent 在这里工作，需是 git 仓库）">
          <input value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="C:\path\to\repo" />
        </Field>
      )}
      <ErrorBox error={error} />
      <div className="row">
        <button className="primary" disabled={busy || !existing || (needCwd && !cwd.trim())} onClick={create}>
          {needCwd ? "创建 agent" : "继续"}
        </button>
      </div>
    </StepCard>
  );
}

function TestStep({ account, agents }: { account: Account; agents: Created[] }) {
  const worker = agents.find((a) => a.role === "worker")?.name ?? `${account.id}-worker`;
  const planner = agents.find((a) => a.role === "planner")?.name ?? `${account.id}-planner`;
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function test() {
    setBusy(true);
    setError(undefined);
    try {
      await api.sendMessage(worker, { text: "Reply with exactly: READY. Do not run any tools." });
      setSent(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <StepCard title="7. 试连（可选）">
      <ul className="plain">
        {agents.map((a) => (
          <li key={a.name}>
            <a href={`#/agents/${encodeURIComponent(a.name)}`}>{a.name}</a>（{a.role}，{a.model ?? "默认模型"}）
            {a.kept ? "：已存在，保留" : "：已创建"}
          </li>
        ))}
      </ul>
      <p>
        给 <code>{worker}</code> 发一条测试消息，确认能连上 Codex。第一次启动要下载适配器，可能需要一分钟。
      </p>
      <ErrorBox error={error} />
      {sent ? (
        <p className="pass">
          已发送。到 <a href={`#/agents/${encodeURIComponent(worker)}`}>{worker}</a> 查看回复。
        </p>
      ) : (
        <div className="row">
          <button className="primary" disabled={busy} onClick={test}>
            发送测试消息
          </button>
        </div>
      )}
      <h3>完成</h3>
      <ul className="plain">
        <li>
          <a href={`#/accounts/${encodeURIComponent(account.id)}`}>查看 {account.id} 的套餐、额度和用量</a>
        </li>
        <li>
          <a href="#/runs">新建 run</a>：Planner 选 <code>{planner}</code>，Worker 选 <code>{worker}</code>
        </li>
      </ul>
    </StepCard>
  );
}
