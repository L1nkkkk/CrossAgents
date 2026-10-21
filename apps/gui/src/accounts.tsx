// Shared pieces of the account views (docs/tasks/M5.md): formatting, the status card with
// one quota bar per rate-limit window, and the account list hook.

import { useEffect, useState } from "react";
import type { Account } from "@bindings/Account";
import type { AccountStatus } from "@bindings/AccountStatus";
import type { Agent } from "@bindings/Agent";
import type { RateWindow } from "@bindings/RateWindow";
import { api } from "./api";
import { time } from "./components";
import { useHubData } from "./hub";

/** All accounts, kept fresh by account events. */
export function useAccounts() {
  return useHubData(
    () => api.listAccounts().then((r) => r.accounts),
    [],
    (e) => e.type === "account.created" || e.type === "account.removed",
  );
}

/** One account's status, re-read after a login finishes. */
export function useAccountStatus(id: string) {
  return useHubData(
    () => api.accountStatus(id),
    [id],
    (e) => e.type === "account.login_finished" && e.data.id === id,
  );
}

/** The account an agent is bound to (`config.account`), if any. */
export function accountOf(agent: Agent): string | undefined {
  const config = agent.config;
  if (config && typeof config === "object" && !Array.isArray(config)) {
    const account = config["account"];
    if (typeof account === "string") return account;
  }
  return undefined;
}

export function accountTitle(account: Account): string {
  return account.label && account.label !== account.id ? `${account.label}（${account.id}）` : account.id;
}

/** 1234567 → "1.23M". */
export function tokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e4) return `${(n / 1e3).toFixed(1)}K`;
  return n.toLocaleString();
}

export function percent(fraction: number): string {
  return `${(fraction * 100).toFixed(fraction > 0 && fraction < 0.1 ? 1 : 0)}%`;
}

/** 18000 → "5 小时"; 604800 → "7 天". */
export function windowLength(seconds: number): string {
  if (seconds % 86400 === 0) return `${seconds / 86400} 天`;
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时`;
  if (seconds >= 3600) return `${(seconds / 3600).toFixed(1)} 小时`;
  return `${Math.round(seconds / 60)} 分钟`;
}

/** Time left until `iso`, e.g. "2 天 3 小时" or "12 分钟". */
export function countdown(iso: string, now: number): string {
  const ms = new Date(iso).getTime() - now;
  if (Number.isNaN(ms)) return iso;
  if (ms <= 0) return "已到";
  const minutes = Math.ceil(ms / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return hours ? `${days} 天 ${hours} 小时` : `${days} 天`;
  if (hours > 0) return mins ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
  return `${mins} 分钟`;
}

/** Re-renders every `ms` so countdowns stay current. */
export function useNow(ms = 30_000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

function date(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString();
}

export function LoginBadge({ status }: { status?: AccountStatus }) {
  if (!status) return <span className="badge">…</span>;
  return status.logged_in ? (
    <span className="badge s-idle">已登录</span>
  ) : (
    <span className="badge s-awaiting_approval">未登录</span>
  );
}

export function SourceBadge({ status }: { status: AccountStatus }) {
  if (!status.source) return null;
  const live = status.source === "live";
  return (
    <span className="source">
      <span className={`badge ${live ? "s-idle" : "s-awaiting_approval"}`}>{live ? "实时" : "快照"}</span>
      {status.as_of && <span className="muted small">截至 {time(status.as_of)}</span>}
    </span>
  );
}

/** `exhausted`: this window is the one that hit the limit (red). */
function QuotaBar({ window: w, exhausted, now }: { window: RateWindow; exhausted: boolean; now: number }) {
  const used = Math.max(0, Math.min(100, w.used_percent));
  const level = exhausted || used >= 90 ? "bad" : used >= 70 ? "warn" : "ok";
  return (
    <div className={`quota ${level}`}>
      <div className="quota-head">
        <strong>{w.window_seconds ? `${windowLength(w.window_seconds)}窗口` : w.name}</strong>
        <span className="muted small">{w.name}</span>
        <span className="spacer" />
        <span className="quota-value">已用 {used.toFixed(used % 1 ? 1 : 0)}%</span>
      </div>
      <div
        className="quota-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={used}
        aria-label={`${w.name} 已用 ${used}%`}
      >
        <div className="quota-fill" style={{ width: `${used}%` }} />
      </div>
      <div className="muted small">
        {exhausted && <span className="fail">已达上限 · </span>}
        {w.resets_at ? (
          <>
            {countdown(w.resets_at, now)}后重置（{time(w.resets_at)}）
          </>
        ) : (
          "重置时间未知"
        )}
      </div>
    </div>
  );
}

function credits(status: AccountStatus): string {
  const c = status.credits;
  if (!c) return "—";
  if (c.unlimited) return "不限";
  if (c.balance !== null) return c.has_credits ? c.balance : `${c.balance}（无可用余额）`;
  return c.has_credits ? "有" : "无";
}

/** Plan, login, quota bars and credits of one account. */
export function AccountStatusCard({ status }: { status: AccountStatus }) {
  const now = useNow();
  // The vendor says a limit is reached but not which one: the full windows, else all.
  const full = (w: RateWindow) => w.used_percent >= 99.5;
  const anyFull = status.rate_limits.some(full);
  const exhausted = (w: RateWindow) => status.limit_reached && (!anyFull || full(w));
  return (
    <div className="card account-status">
      <div className="page-header">
        <h3>状态</h3>
        <LoginBadge status={status} />
        <span className="spacer" />
        <SourceBadge status={status} />
      </div>
      {status.note && <div className="note">{status.note}</div>}
      <dl className="kv">
        <dt>套餐</dt>
        <dd>{status.plan ? <strong className="plan">{status.plan}</strong> : "—"}</dd>
        <dt>邮箱</dt>
        <dd>{status.email ?? "—"}</dd>
        <dt>登录方式</dt>
        <dd>{status.auth_mode ?? "—"}</dd>
        <dt>续费 / 到期</dt>
        <dd>{status.subscription_until ? date(status.subscription_until) : "—"}</dd>
        <dt>余额</dt>
        <dd>{credits(status)}</dd>
      </dl>
      <h3 className="quota-title">额度</h3>
      {status.rate_limits.length === 0 && <p className="muted small">没有额度信息。</p>}
      {status.rate_limits.map((w, i) => (
        <QuotaBar key={`${w.name}-${i}`} window={w} exhausted={exhausted(w)} now={now} />
      ))}
    </div>
  );
}
