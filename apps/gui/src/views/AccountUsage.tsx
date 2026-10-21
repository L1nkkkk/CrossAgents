import { useState, type MouseEvent } from "react";
import type { AccountUsageGroup } from "@bindings/AccountUsageGroup";
import type { AccountUsageRow } from "@bindings/AccountUsageRow";
import { api } from "../api";
import { percent, tokens } from "../accounts";
import { ErrorBox } from "../components";
import { useHubData } from "../hub";

const GROUPS: { by: AccountUsageGroup; label: string }[] = [
  { by: "day", label: "按天" },
  { by: "model", label: "按模型" },
  { by: "origin", label: "按来源" },
  { by: "agent", label: "按 agent" },
  { by: "role", label: "按角色" },
  { by: "run", label: "按 run" },
];

/** Bars drawn at most; the table below always has every row. */
const CHART_ROWS = 40;

/** Token use of one account from the vendor's session logs, with cache hits. */
export function AccountUsage({ id }: { id: string }) {
  const [by, setBy] = useState<AccountUsageGroup>("day");
  const usage = useHubData(
    () => api.accountUsage(id, by),
    [id, by],
    // New sessions and finished turns add to the vendor's logs.
    (e) => e.type === "agent.session_started" || e.type === "agent.turn_completed",
  );
  const data = usage.data?.by === by ? usage.data : undefined;

  return (
    <section>
      <header className="page-header">
        <h2>用量</h2>
        <div className="segmented">
          {GROUPS.map((g) => (
            <button key={g.by} className={g.by === by ? "active" : ""} onClick={() => setBy(g.by)}>
              {g.label}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <button onClick={usage.reload}>刷新</button>
      </header>
      <ErrorBox error={usage.error} />
      {!data && !usage.error && <p className="muted">加载中…</p>}
      {data && (
        <>
          <div className="stats">
            <Stat label="输入 token" value={tokens(data.total.input_tokens)} />
            <Stat label="缓存命中率" value={percent(data.total_cache_hit_rate)} hint={`${tokens(data.total.cached_input_tokens)} 来自缓存`} />
            <Stat label="输出 token" value={tokens(data.total.output_tokens)} hint={`其中推理 ${tokens(data.total.reasoning_output_tokens)}`} />
            <Stat label="会话" value={data.total.sessions.toLocaleString()} />
          </div>
          {data.rows.length === 0 ? (
            <p className="muted">这个账号还没有会话记录。</p>
          ) : (
            <>
              <InputChart rows={data.rows.slice(0, CHART_ROWS)} by={by} />
              {data.rows.length > CHART_ROWS && (
                <p className="muted small">图中只画了前 {CHART_ROWS} 行，完整数据见下表。</p>
              )}
              <UsageTable rows={data.rows} by={by} />
            </>
          )}
        </>
      )}
    </section>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="stat">
      <div className="muted small">{label}</div>
      <div className="stat-value">{value}</div>
      {hint && <div className="muted small">{hint}</div>}
    </div>
  );
}

const LABEL_W = 170;
const VALUE_W = 120;
const BAR_H = 16;
const ROW_H = 26;
const CHART_W = 760;

type Tip = { x: number; y: number; width: number; row: AccountUsageRow };

/** Horizontal stacked bars: input split into cached (from the prompt cache) and uncached. */
function InputChart({ rows, by }: { rows: AccountUsageRow[]; by: AccountUsageGroup }) {
  const [tip, setTip] = useState<Tip>();
  const max = Math.max(1, ...rows.map((r) => r.totals.input_tokens));
  const plotW = CHART_W - LABEL_W - VALUE_W;
  const height = rows.length * ROW_H + 4;
  const scale = (n: number) => (n / max) * plotW;

  function hover(e: MouseEvent, row: AccountUsageRow) {
    const box = (e.currentTarget as SVGElement).ownerSVGElement!.parentElement!.getBoundingClientRect();
    setTip({ x: e.clientX - box.left, y: e.clientY - box.top, width: box.width, row });
  }

  return (
    <div className="card usage-chart">
      <div className="legend">
        <span>
          <i className="swatch cached" />
          缓存命中的输入
        </span>
        <span>
          <i className="swatch uncached" />
          未命中缓存的输入
        </span>
        <span className="muted small">右侧：输入合计 · 命中率</span>
      </div>
      <div className="chart-wrap" onMouseLeave={() => setTip(undefined)}>
        <svg viewBox={`0 0 ${CHART_W} ${height}`} width="100%" role="img" aria-label="各分组的输入 token：缓存命中与未命中">
          {rows.map((row, i) => {
            const y = i * ROW_H + (ROW_H - BAR_H) / 2;
            const cached = scale(row.totals.cached_input_tokens);
            const uncached = scale(row.totals.input_tokens - row.totals.cached_input_tokens);
            // A 2px surface gap separates the two segments when both are drawn.
            const gap = cached > 2 && uncached > 2 ? 2 : 0;
            return (
              <g key={row.key} onMouseMove={(e) => hover(e, row)}>
                {/* Hit target: the whole row, not just the bar. */}
                <rect x={0} y={i * ROW_H} width={CHART_W} height={ROW_H} className="hit" />
                <text x={LABEL_W - 8} y={y + BAR_H / 2} className="axis-label" textAnchor="end" dominantBaseline="central">
                  {shorten(label(row.key, by), 22)}
                </text>
                {cached > 0 && <rect x={LABEL_W} y={y} width={Math.max(cached - gap, 1)} height={BAR_H} rx={3} className="bar cached" />}
                {uncached > 0 && (
                  <rect x={LABEL_W + cached} y={y} width={Math.max(uncached, 1)} height={BAR_H} rx={3} className="bar uncached" />
                )}
                <text x={LABEL_W + scale(row.totals.input_tokens) + 6} y={y + BAR_H / 2} className="value-label" dominantBaseline="central">
                  {tokens(row.totals.input_tokens)} · {percent(row.cache_hit_rate)}
                </text>
              </g>
            );
          })}
        </svg>
        {tip && (
          <div className="tooltip" style={{ left: Math.max(0, Math.min(tip.x + 12, tip.width - 230)), top: tip.y + 12 }}>
            <strong>{label(tip.row.key, by)}</strong>
            <div>
              <i className="swatch cached" />
              缓存命中 {tip.row.totals.cached_input_tokens.toLocaleString()}
            </div>
            <div>
              <i className="swatch uncached" />
              未命中 {(tip.row.totals.input_tokens - tip.row.totals.cached_input_tokens).toLocaleString()}
            </div>
            <div>命中率 {percent(tip.row.cache_hit_rate)}</div>
            <div>输出 {tip.row.totals.output_tokens.toLocaleString()} · 会话 {tip.row.totals.sessions}</div>
          </div>
        )}
      </div>
    </div>
  );
}

function label(key: string, by: AccountUsageGroup): string {
  if (key === "outside CrossAgents") return "CrossAgents 之外";
  // The hub's key for CrossAgents sessions it cannot attribute further.
  if (key === "(unknown CrossAgents agent)") return by === "run" ? "（不属于任何 run）" : "（未知的 CrossAgents agent）";
  if (by === "run" && /^[0-9a-f-]{36}$/i.test(key)) return key.slice(0, 8);
  return key;
}

function shorten(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function UsageTable({ rows, by }: { rows: AccountUsageRow[]; by: AccountUsageGroup }) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th>{GROUPS.find((g) => g.by === by)?.label.replace("按", "").trim()}</th>
          <th className="num">会话</th>
          <th className="num">输入</th>
          <th className="num">缓存命中</th>
          <th className="num">命中率</th>
          <th className="num">输出</th>
          <th className="num">推理</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.key}>
            <td>
              {by === "run" && /^[0-9a-f-]{36}$/i.test(row.key) ? (
                <a href={`#/runs/${row.key}`}>{label(row.key, by)}</a>
              ) : by === "agent" && !row.key.startsWith("(") && row.key !== "outside CrossAgents" ? (
                <a href={`#/agents/${encodeURIComponent(row.key)}`}>{row.key}</a>
              ) : (
                label(row.key, by)
              )}
            </td>
            <td className="num">{row.totals.sessions}</td>
            <td className="num">{row.totals.input_tokens.toLocaleString()}</td>
            <td className="num">{row.totals.cached_input_tokens.toLocaleString()}</td>
            <td className="num">{percent(row.cache_hit_rate)}</td>
            <td className="num">{row.totals.output_tokens.toLocaleString()}</td>
            <td className="num">{row.totals.reasoning_output_tokens.toLocaleString()}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
