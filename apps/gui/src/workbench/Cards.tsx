import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  Activity,
  ArrowUpRight,
  Boxes,
  ChevronDown,
  ChevronRight,
  CircleCheckBig,
  Gauge,
  GripVertical,
  LayoutDashboard,
  PanelsTopLeft,
  SlidersHorizontal,
} from "lucide-react";
import { RegisteredBody } from "../extensions/page/panels";
import { handlersFor } from "../extensions/page/Host";
import { groupPoolAccounts } from "../lib/accountPool";
import { resetText } from "../lib/quota";
import { todoItems } from "../lib/todos";
import { runState, taskState, progress } from "../lib/taskState";
import { allowed, monitorKey, range, type Mode, type Slot, type Zone } from "../lib/workbench";
import { useBoard, type Widget } from "./state";

export function Glyph({ id }: { id: string }) {
  const Icon =
    id === "work"
      ? Boxes
      : id === "approvals"
        ? CircleCheckBig
        : id === "quota"
          ? Gauge
          : id === monitorKey
            ? Activity
            : PanelsTopLeft;
  return <Icon size={15} aria-hidden />;
}
export function Picker() {
  const { prefs, layout, change } = useBoard();
  return (
    <select className="wb-picker" aria-label="切换工作布局" value={layout.id} onChange={(e) => change(e.target.value)}>
      {prefs.layouts.map((l) => (
        <option key={l.id} value={l.id}>
          {l.title}
        </option>
      ))}
    </select>
  );
}
export function LayoutButton() {
  const { edit, layout } = useBoard();
  return (
    <button
      type="button"
      className="tb-btn wb-layout-button"
      onClick={edit}
      title={"编辑布局 · " + layout.title}
      aria-label="编辑工作布局"
    >
      <SlidersHorizontal size={15} />
    </button>
  );
}
function Line({
  href,
  title,
  sub,
  end,
  tone = "",
}: {
  href?: string;
  title: string;
  sub?: string;
  end?: ReactNode;
  tone?: string;
}) {
  return (
    <a className="wb-line" href={href} title={title} aria-disabled={!href || undefined}>
      <span>
        <strong>{title}</strong>
        {sub && <small>{sub}</small>}
      </span>
      <span className={"wb-tag " + tone}>{end}</span>
    </a>
  );
}
function Builtin({ widget, mode }: { widget: Widget; mode: Mode }) {
  const {
    projects: { tree },
    questions,
    quota,
  } = useBoard();
  const mini = mode === "mini",
    compact = mode === "compact";
  const missing = (error?: string) => <span className="wb-empty">{error ? "暂时无法读取" : "正在加载…"}</span>;
  if (widget.key === "quota") {
    if (!quota.data) return missing(quota.error ? String(quota.error) : undefined);
    const accounts = groupPoolAccounts(quota.data.accounts);
    const ok = accounts.filter((a) => !a.unavailable).length;
    if (mini)
      return (
        <a href={widget.href}>
          账号 {ok}/{accounts.length} 可用
        </a>
      );
    return (
      <>
        <div className="wb-number">
          {ok}
          <small> / {accounts.length} 个账号可用</small>
        </div>
        {!accounts.length && (
          <span className="wb-empty">
            暂无账号，<a href="#/usage">查看用量</a>
          </span>
        )}
        {accounts.map((entry) => {
          const w = entry.tightestWindow;
          const remaining = w ? range(100 - Math.round(entry.usedPercent), 0, 100) : null;
          const info = entry.allOffline
            ? "节点离线"
            : !entry.anyLoggedIn
              ? "未登录"
              : entry.atRisk
                ? "需关注"
                : entry.allEgressBlocked
                  ? "出口异常"
                  : entry.limitReached
                    ? "已耗尽"
                    : remaining === null
                      ? "未上报"
                      : "剩余 " + remaining + "%";
          return (
            <div key={entry.key} className="wb-account">
              <Line
                href={widget.href}
                title={entry.displayName || entry.provider}
                tone={entry.pillTone}
                end={info}
                sub={
                  compact
                    ? undefined
                    : [entry.provider, w?.resets_at && resetText(w.resets_at)].filter(Boolean).join(" · ")
                }
              />
              {remaining !== null && !entry.unavailable && (
                <div className="wb-meter">
                  <i style={{ width: remaining + "%" }} />
                </div>
              )}
            </div>
          );
        })}
      </>
    );
  }
  if (!tree.data) return missing(tree.error);
  const runs = tree.data;
  if (widget.key === "work") {
    const active = runs.filter((d) => runState(d.run.status).bucket === "active");
    if (mini) return <a href={widget.href}>Work · {active.length} 进行中</a>;
    return (
      <>
        <div className="wb-number">
          {active.length}
          <small> 进行中 · 最近 {runs.length} 轮</small>
        </div>
        {!runs.length && (
          <span className="wb-empty">
            还没有工作轮次，<a href={widget.href}>进入工作组</a>
          </span>
        )}
        {runs.map(({ run, tasks }) => {
          const state = runState(run.status);
          const path = "#/runs/" + encodeURIComponent(run.id);
          const showTasks = !compact && state.bucket !== "ended" && tasks.length > 0;
          return (
            <div key={run.id} className="wb-run">
              <Line
                title={run.title}
                sub={progress(tasks)}
                tone={state.tone}
                end={state.word}
                href={
                  run.work_id ? "#/work/" + encodeURIComponent(run.work_id) + "/" + encodeURIComponent(run.id) : path
                }
              />
              {showTasks && (
                <div className="wb-tasks">
                  {tasks.map((task) => {
                    const status = taskState(task, tasks);
                    return (
                      <Line
                        key={task.id}
                        title={task.title}
                        href={path + "/tasks/" + encodeURIComponent(task.id)}
                        tone={status.tone}
                        end={status.word}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </>
    );
  }
  if (!questions.data) return missing(questions.error);
  const waiting = todoItems({ items: questions.data.items, runs, now: Date.now() }).filter(
    (t) => t.kind === "approval" || t.kind === "acceptance" || t.kind === "question",
  );
  if (mini) return <a href={waiting[0]?.href ?? widget.href}>待处理 {waiting.length}</a>;
  return (
    <>
      <div className="wb-number">
        {waiting.length}
        <small> 项待处理 · 提问与近期任务</small>
      </div>
      {!waiting.length && (
        <span className="wb-empty">
          <CircleCheckBig size={19} /> 暂无待处理事项
        </span>
      )}
      {waiting.map((t) => (
        <Line
          key={t.kind + t.id}
          href={t.href}
          title={t.summary}
          sub={t.reason ?? (!compact ? new Date(t.since).toLocaleString() : undefined)}
          end={t.kind === "approval" ? "审批" : t.kind === "acceptance" ? "验收" : "回答"}
          tone="warn"
        />
      ))}
    </>
  );
}
export function Content({ widget, mode }: { widget: Widget; mode: Mode }) {
  const page = widget.page;
  if (!page) return <Builtin widget={widget} mode={mode} />;
  const render = page.widget?.views[mode] ?? (mode === "compact" ? page.sidebar : undefined) ?? page.render;
  return <RegisteredBody key={mode} registration={{ ...page, render }} handlersFor={handlersFor} />;
}
export function slotStyle(slot: Slot): CSSProperties {
  return { "--wb-cols": slot.width, "--wb-height": slot.height + "px" } as CSSProperties;
}
function Card({ slot }: { slot: Slot }) {
  const { catalog, layout, update } = useBoard();
  const widget = catalog.get(slot.widget);
  const title = slot.title || widget?.title || (slot.widget === monitorKey ? "节点监控" : slot.widget);
  if (!widget || !allowed(widget, slot.zone).length)
    return slot.zone === "dashboard" ? (
      <article className="wb-card wb-missing" style={slotStyle(slot)}>
        <Glyph id={slot.widget} />
        <b>{title}</b>
        <a href="#/extensions">在插件中心查看</a>
      </article>
    ) : null;
  const choices = allowed(widget, slot.zone);
  const mode = choices.includes(slot.mode) ? slot.mode : choices[0];
  if (slot.zone === "statusbar")
    return (
      <div className="wb-status-item" title={title}>
        <Content widget={widget} mode={mode} />
      </div>
    );
  const toggle = () =>
    update({ ...layout, slots: layout.slots.map((s) => (s.id === slot.id ? { ...s, folded: !s.folded } : s)) });
  return (
    <article
      className={"wb-card" + (slot.folded ? " wb-folded" : "")}
      data-widget={slot.widget}
      style={slotStyle(slot)}
    >
      <div className="wb-card-head">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={!slot.folded}
          aria-label={(slot.folded ? "展开" : "收起") + title}
        >
          {slot.folded ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
        </button>
        <a href={widget.href} title={"打开" + title}>
          <Glyph id={slot.widget} />
          <span>{title}</span>
          <ArrowUpRight size={14} />
        </a>
      </div>
      {!slot.folded && (
        <div className="wb-body">
          <Content widget={widget} mode={mode} />
        </div>
      )}
    </article>
  );
}
function visibleIn(slot: Slot, zone: Zone, catalog: Map<string, Widget>) {
  if (slot.zone !== zone || slot.hidden) return false;
  const widget = catalog.get(slot.widget);
  return zone === "dashboard" || !!(widget && allowed(widget, zone).length);
}
export function Region({ zone }: { zone: Zone }) {
  const { layout, catalog, edit } = useBoard();
  const items = layout.slots.filter((s) => visibleIn(s, zone, catalog));
  if (!items.length)
    return zone === "dashboard" ? (
      <button className="wb-add" onClick={edit}>
        ＋ 添加模块
      </button>
    ) : null;
  return (
    <div className={"wb-region wb-" + zone}>
      {items.map((s) => (
        <Card key={s.id} slot={s} />
      ))}
    </div>
  );
}

export function Dashboard() {
  const { edit, notice, projects } = useBoard();
  return (
    <div className="page wb-page">
      <div className="wb-wrap">
        <div className="wb-heading">
          <div>
            <h1>
              <LayoutDashboard size={22} />
              工作台
            </h1>
            <small>
              {projects.list.length} 个项目 · {projects.agents.data?.filter((a) => !a.archived_at).length ?? 0} 个会话
            </small>
          </div>
          <Picker />
          <button className="primary" onClick={edit}>
            <SlidersHorizontal size={14} /> 编辑布局
          </button>
        </div>
        {notice && <p role="alert">{notice}</p>}
        <Region zone="dashboard" />
      </div>
    </div>
  );
}
export function Stage({ children }: { children: ReactNode }) {
  const { layout, catalog } = useBoard();
  const [overlay, setOverlay] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const right = layout.slots.some((s) => visibleIn(s, "right", catalog));
  useEffect(() => {
    if (!right) return;
    const observer = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width <= 710));
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, [right]);
  useEffect(() => setOverlay(false), [layout.id, narrow]);
  return (
    <div
      ref={ref}
      className="wb-stage"
      style={
        {
          "--wb-right-width": layout.rightWidth + "px",
          "--wb-bottom-height": layout.bottomHeight + "px",
        } as CSSProperties
      }
    >
      <div className="wb-middle">
        {children}
        <Region zone="bottom" />
      </div>
      {right && narrow && overlay && (
        <button aria-label="关闭工作台侧栏" className="wb-scrim" onClick={() => setOverlay(false)} />
      )}
      {right && (
        <div className={"wb-aux" + (overlay ? " wb-open" : "")}>
          <button
            className="wb-aux-toggle"
            aria-expanded={overlay}
            onClick={() => setOverlay((v) => !v)}
            title="工作台侧栏"
          >
            <GripVertical size={15} />
          </button>
          {(!narrow || overlay) && <Region zone="right" />}
        </div>
      )}
    </div>
  );
}
