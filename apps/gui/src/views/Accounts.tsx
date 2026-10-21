import { useState } from "react";
import type { Account } from "@bindings/Account";
import { api, errorText } from "../api";
import { navigate } from "../App";
import { AccountStatusCard, LoginBadge, accountOf, accountTitle, useAccountStatus, useAccounts } from "../accounts";
import { ErrorBox, time, useAgents } from "../components";
import { AccountUsage } from "./AccountUsage";
import { LoginPanel } from "./Login";

export function AccountsView() {
  const accounts = useAccounts();
  const list = accounts.data ?? [];

  return (
    <div>
      <header className="page-header">
        <h1>账号</h1>
        <span className="spacer" />
        <button className="primary" onClick={() => navigate("setup", "codex")}>
          接入 Codex
        </button>
      </header>
      <ErrorBox error={accounts.error} />
      {accounts.data && !list.length && (
        <div className="card">
          <p>还没有账号。用「接入 Codex」导入现有的 Codex 登录，或新建一个账号并登录。</p>
        </div>
      )}
      {list.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>账号</th>
              <th>厂商</th>
              <th>登录</th>
              <th>套餐</th>
              <th>目录</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.map((account) => (
              <AccountRow key={account.id} account={account} />
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function AccountRow({ account }: { account: Account }) {
  const status = useAccountStatus(account.id);
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <tr>
        <td>
          <a href={`#/accounts/${encodeURIComponent(account.id)}`}>
            <strong>{accountTitle(account)}</strong>
          </a>
        </td>
        <td>{account.provider}</td>
        <td>{status.error ? <span className="muted small">{status.error}</span> : <LoginBadge status={status.data} />}</td>
        <td>{status.data?.plan ?? <span className="muted">—</span>}</td>
        <td>
          <code>{account.home}</code>
        </td>
        <td className="num">
          <button className="danger" onClick={() => setConfirming(!confirming)}>
            移除
          </button>
        </td>
      </tr>
      {confirming && (
        <tr>
          <td colSpan={6}>
            <RemoveConfirm account={account} onDone={() => setConfirming(false)} />
          </td>
        </tr>
      )}
    </>
  );
}

/** Asks before forgetting an account, and says which agents still name it. */
function RemoveConfirm({ account, onDone, after }: { account: Account; onDone: () => void; after?: () => void }) {
  const agents = useAgents();
  const bound = (agents.data ?? []).filter((a) => accountOf(a) === account.id);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function remove() {
    setBusy(true);
    setError(undefined);
    try {
      await api.removeAccount(account.id);
      onDone();
      after?.();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="confirm">
      <p>
        从 CrossAgents 中移除账号 <strong>{account.id}</strong>？登录信息和会话记录<strong>仍保留在磁盘上</strong>（
        <code>{account.home}</code>），不会被删除；以后可以重新添加这个目录。
      </p>
      {bound.length > 0 && (
        <p className="warn-text">
          这些 agent 仍绑定着它，移除后将无法启动：{bound.map((a) => a.name).join("、")}
        </p>
      )}
      <ErrorBox error={error} />
      <div className="row">
        <button className="danger" disabled={busy} onClick={remove}>
          确认移除
        </button>
        <button onClick={onDone}>取消</button>
      </div>
    </div>
  );
}

export function AccountDetailView({ id }: { id: string }) {
  const accounts = useAccounts();
  const account = accounts.data?.find((a) => a.id === id);
  const status = useAccountStatus(id);
  const agents = useAgents();
  const bound = (agents.data ?? []).filter((a) => accountOf(a) === id);
  const [confirming, setConfirming] = useState(false);
  const [login, setLogin] = useState(false);

  if (accounts.data && !account) {
    return (
      <div>
        <p className="crumbs">
          <a href="#/accounts">账号</a> /
        </p>
        <p className="muted">没有账号 {id}。</p>
      </div>
    );
  }

  return (
    <div>
      <p className="crumbs">
        <a href="#/accounts">账号</a> /
      </p>
      <header className="page-header">
        <h1>{account ? accountTitle(account) : id}</h1>
        {account && <span className="badge">{account.provider}</span>}
        <span className="spacer" />
        <button onClick={status.reload} disabled={status.loading}>
          刷新
        </button>
        <button onClick={() => setLogin(!login)}>{status.data?.logged_in ? "重新登录" : "登录"}</button>
        <button className="danger" onClick={() => setConfirming(!confirming)}>
          移除
        </button>
      </header>
      {account && confirming && (
        <RemoveConfirm account={account} onDone={() => setConfirming(false)} after={() => navigate("accounts")} />
      )}
      {login && <LoginPanel id={id} onClose={() => setLogin(false)} />}
      <ErrorBox error={status.error} />
      {account && (
        <dl className="kv card">
          <dt>目录</dt>
          <dd>
            <code>{account.home}</code>
          </dd>
          <dt>添加于</dt>
          <dd>{time(account.created_at)}</dd>
          <dt>使用它的 agent</dt>
          <dd>
            {bound.length
              ? bound.map((a, i) => (
                  <span key={a.id}>
                    {i > 0 && "、"}
                    <a href={`#/agents/${encodeURIComponent(a.name)}`}>{a.name}</a>
                  </span>
                ))
              : "—"}
          </dd>
        </dl>
      )}
      {status.data && <AccountStatusCard status={status.data} />}
      {!status.data && !status.error && <p className="muted">读取状态…</p>}
      <AccountUsage id={id} />
    </div>
  );
}
