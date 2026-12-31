import { useEffect, useRef, useState, type PointerEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  EyeOff,
  GripVertical,
  Pin,
  Plus,
  Redo2,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import {
  allowed,
  decode,
  draft,
  exportLayout,
  initialLayouts,
  makeSlot,
  modeTitle,
  monitorKey,
  place,
  range,
  relocate,
  removeLayout,
  resolveLayout,
  revise,
  zones,
  zoneTitle,
  type Layout,
  type Mode,
  type Preferences,
  type Slot,
  type Zone,
} from "../lib/workbench";
import { Content, Glyph, slotStyle } from "./Cards";
import { useBoard, withDefaults, type Widget } from "./state";

type Target = { zone: Zone; before?: string };
function hit(x: number, y: number): Target | undefined {
  const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-drop]");
  if (el) return { zone: el.dataset.drop as Zone, before: el.dataset.before };
}
function Range({
  title,
  value,
  min,
  max,
  onChange,
}: {
  title: string;
  value: number;
  min: number;
  max: number;
  onChange: (n: number) => void;
}) {
  return (
    <label>
      {title} · {value}
      {max === 12 ? " / 12" : " px"}
      <input type="range" min={min} max={max} value={value} onChange={(e) => onChange(e.target.valueAsNumber)} />
    </label>
  );
}
export function Editor({ close }: { close: () => void }) {
  const board = useBoard();
  const { catalog, project } = board;
  const dialog = useRef<HTMLDialogElement>(null);
  const [history, setHistory] = useState(() => draft(board.prefs));
  const prefs = history.present;
  const [scope, setScope] = useState(project);
  const layout = withDefaults(resolveLayout(prefs, scope), catalog);
  const [selected, select] = useState(layout.slots[0]?.id);
  // Choosing a layout in a project must leave all other projects alone.
  function activate(p: Preferences, id: string) {
    submit(scope ? { ...p, bindings: { ...p.bindings, [scope]: id } } : { ...p, active: id });
  }
  const [json, setJSON] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [target, setTarget] = useState<Target>();
  const [resize, setResize] = useState<Slot>();
  const gesture = useRef<{ move: (e: PointerEvent) => void; end: (e: PointerEvent) => void } | null>(null);
  const picked = layout.slots.find((s) => s.id === selected);
  const spec = picked && catalog.get(picked.widget);
  const items = layout.slots;
  const title = (s: Slot) =>
    s.title || catalog.get(s.widget)?.title || (s.widget === monitorKey ? "节点监控" : s.widget);
  const submit = (next: Preferences | "undo" | "redo") => {
    setHistory((h) => revise(h, next));
    setError("");
  };
  function update(patch: Partial<Layout>) {
    submit({ ...prefs, layouts: prefs.layouts.map((l) => (l.id === layout.id ? { ...layout, ...patch } : l)) });
  }
  function patch(part: Partial<Slot>) {
    update({ slots: items.map((s) => (s.id === selected ? { ...s, ...part } : s)) });
  }
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  function save() {
    if (prefs.layouts.some((l) => !l.title.trim())) return setError("请填写布局名称");
    if (board.persist(prefs)) close();
  }
  function clone(l: Layout) {
    if (prefs.layouts.length >= 24) return setError("最多可保存 24 个布局");
    const copy = { ...l, id: crypto.randomUUID(), title: l.title.slice(0, 43) + " 副本" };
    activate({ ...prefs, layouts: [...prefs.layouts, copy] }, copy.id);
    select(copy.slots[0]?.id);
    setJSON(null);
  }
  function add(w: Widget, dest?: Target, source?: Slot) {
    if (items.length >= 48) return setError("每个布局最多放置 48 张卡片");
    const zone = dest?.zone ?? zones.find((z) => allowed(w, z).length);
    if (!zone || !allowed(w, zone).length) return setError("该模块不支持这个位置");
    const slot = source
      ? { ...source, id: crypto.randomUUID(), hidden: false, pinned: false }
      : makeSlot(w.key, zone, allowed(w, zone)[0]);
    update({ slots: place(items, slot, dest?.before) });
    select(slot.id);
  }
  function remove(slot: Slot) {
    const slots = items.filter((s) => s.id !== slot.id);
    const dismissed = new Set(layout.dismissed);
    if (!slots.some((s) => s.widget === slot.widget) && slot.widget.startsWith("ext:")) dismissed.add(slot.widget);
    update({ slots, dismissed: [...dismissed] });
  }
  function move(s: Slot, w: Widget, dest: Target) {
    if (!allowed(w, dest.zone).length) return setError("该模块不支持这个位置");
    const slots = relocate(items, s, w, dest.zone, dest.before);
    if (slots !== items) update({ slots });
    select(s.id);
  }
  function start(e: PointerEvent, w: Widget, s?: Slot) {
    if (e.button !== 0 || s?.pinned) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const x = e.clientX,
      y = e.clientY;
    let dragged = false;
    gesture.current = {
      move(ev) {
        if (!dragged && Math.hypot(ev.clientX - x, ev.clientY - y) < 5) return;
        dragged = true;
        const dest = hit(ev.clientX, ev.clientY);
        setTarget(dest && allowed(w, dest.zone).length ? dest : undefined);
      },
      end(ev) {
        if (!dragged) return;
        const dest = hit(ev.clientX, ev.clientY);
        if (dest) s ? move(s, w, dest) : add(w, dest);
      },
    };
  }
  function size(e: PointerEvent, s: Slot) {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const step = e.currentTarget.parentElement!.parentElement!.clientWidth / 12;
    const x = e.clientX,
      y = e.clientY;
    select(s.id);
    let next = s;
    gesture.current = {
      move(ev) {
        next = {
          ...s,
          width:
            s.zone === "dashboard" || s.zone === "bottom"
              ? range(s.width + Math.round((ev.clientX - x) / step), 3, 12)
              : s.width,
          height: range(s.height + (ev.clientY - y) / 0.55, 100, 800),
        };
        next.height = Math.round(next.height);
        setResize(next);
      },
      end() {
        if (next !== s) update({ slots: items.map((i) => (i.id === s.id ? next : i)) });
      },
    };
  }
  function clear() {
    gesture.current = null;
    setTarget(undefined);
    setResize(undefined);
  }
  function shift(delta: number) {
    if (!picked) return;
    const i = items.indexOf(picked),
      adjacent = items.filter((s) => s.zone === picked.zone);
    const j = items.indexOf(adjacent[adjacent.indexOf(picked) + delta]);
    if (j < 0 || items[j].pinned) return;
    const slots = [...items];
    [slots[i], slots[j]] = [slots[j], slots[i]];
    update({ slots });
  }
  function region(zone: Zone) {
    const visible = items.filter((s) => s.zone === zone && !s.hidden);
    return (
      <section
        key={zone}
        data-drop={zone}
        className={"wb-drop wb-preview-" + zone + (target?.zone === zone ? " wb-over" : "")}
      >
        <h3>
          {zoneTitle[zone]} <small>{visible.length}</small>
        </h3>
        <div className="wb-grid">
          {visible.map((s) => {
            const w = catalog.get(s.widget);
            const choices = w && allowed(w, zone);
            const mode = choices?.includes(s.mode) ? s.mode : choices?.[0];
            const shown = resize?.id === s.id ? resize : s;
            return (
              <article
                className={
                  "wb-card wb-preview-card" +
                  (selected === s.id ? " wb-selected" : "") +
                  (target?.before === s.id ? " wb-before" : "")
                }
                key={s.id}
                data-drop={zone}
                data-before={s.id}
                style={slotStyle(shown)}
                onClick={() => select(s.id)}
              >
                <button
                  className="wb-handle"
                  type="button"
                  onPointerDown={(e) => w && start(e, w, s)}
                  onFocus={() => select(s.id)}
                >
                  {s.pinned ? <Pin size={14} /> : <GripVertical size={15} />}
                  <Glyph id={s.widget} />
                  <span>{title(s)}</span>
                </button>
                <div inert className="wb-body">
                  {w && mode ? <Content widget={w} mode={mode} /> : <small>模块暂不可用</small>}
                </div>
                {!s.pinned && zone !== "statusbar" && (
                  <div className="wb-resize" title="拖动调整尺寸" onPointerDown={(e) => size(e, s)} />
                )}
              </article>
            );
          })}
        </div>
        {!visible.length && <div className="wb-target">拖到这里</div>}
      </section>
    );
  }
  const preset = initialLayouts().layouts.find((l) => l.id === layout.id);
  const pinned = picked?.pinned;
  return (
    <dialog
      className="wb-editor"
      aria-label="编辑工作布局"
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        if (json !== null) {
          setError("");
          setJSON(null);
        } else close();
      }}
      onPointerMove={(e) => gesture.current?.move(e)}
      onPointerUp={(e) => {
        gesture.current?.end(e);
        clear();
      }}
      onPointerCancel={clear}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (
          json === null &&
          (e.ctrlKey || e.metaKey) &&
          !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)
        ) {
          if (e.key.toLowerCase() === "z" || e.key.toLowerCase() === "y") {
            e.preventDefault();
            submit(e.shiftKey || e.key.toLowerCase() === "y" ? "redo" : "undo");
          }
        }
      }}
    >
      <header inert={json !== null}>
        <b>编辑布局</b>
        <select aria-label="布局" value={layout.id} onChange={(e) => activate(prefs, e.target.value)}>
          {prefs.layouts.map((l) => (
            <option key={l.id} value={l.id}>
              {l.title || "未命名"}
            </option>
          ))}
        </select>
        <button title="撤销" disabled={!history.past.length} onClick={() => submit("undo")}>
          <Undo2 size={16} />
        </button>
        <button title="重做" disabled={!history.future.length} onClick={() => submit("redo")}>
          <Redo2 size={16} />
        </button>
        <small>
          {scope ? (board.projects.list.find((p) => p.key === scope)?.name ?? "当前项目") : "全局"} ·
          编辑会影响所有使用此布局的项目
        </small>
        <span className="wb-spacer" />
        <button onClick={close}>取消</button>
        <button className="primary" onClick={save}>
          <Check size={15} /> 保存布局
        </button>
      </header>
      {(error || board.notice) && <div role="alert">{error || board.notice}</div>}
      <div className="wb-edit-main" inert={json !== null}>
        <aside>
          <h3>模块库</h3>
          <small>拖到区域，或点击 ＋ 添加</small>
          {[...catalog.values()].map((w) => (
            <div key={w.key} className="wb-library">
              <div onPointerDown={(e) => start(e, w)}>
                <Glyph id={w.key} />
                <span>
                  {w.title}
                  <small>{w.origin}</small>
                </span>
              </div>
              <button title={"添加" + w.title} onClick={() => add(w)}>
                <Plus size={15} />
              </button>
            </div>
          ))}
          {items.some((s) => s.hidden) && <h3>已隐藏</h3>}
          {items
            .filter((s) => s.hidden)
            .map((s) => (
              <button
                className="wb-hidden"
                key={s.id}
                onClick={() => {
                  select(s.id);
                  update({ slots: items.map((i) => (i === s ? { ...i, hidden: false } : i)) });
                }}
              >
                显示 {title(s)} · {zoneTitle[s.zone]}
              </button>
            ))}
          <hr />
          <label>
            布局名称
            <input value={layout.title} maxLength={48} onChange={(e) => update({ title: e.target.value })} />
          </label>
          <div className="wb-actions">
            <button onClick={() => clone(layout)}>另存为</button>
            <button disabled={prefs.layouts.length === 1} onClick={() => submit(removeLayout(prefs, layout.id))}>
              删除布局
            </button>
            <button onClick={() => setJSON(exportLayout(layout))}>导出</button>
            <button onClick={() => setJSON("")}>导入</button>
            {preset && <button onClick={() => update({ ...preset, dismissed: [] })}>还原预设</button>}
          </div>
          <hr />
          <label>
            切换布局适用范围
            <select value={scope} onChange={(e) => setScope(e.target.value)}>
              <option value="">全局</option>
              {board.projects.list.map((p) => (
                <option key={p.key} value={p.key} title={p.path}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <small>
            {scope && !Object.hasOwn(prefs.bindings, scope) ? "跟随全局" : "当前布局"} · {layout.title}
          </small>
          <div className="wb-actions">
            {scope && <button onClick={() => clone(layout)}>复制到此项目</button>}
            {scope && Object.hasOwn(prefs.bindings, scope) && (
              <button
                onClick={() => {
                  const bindings = { ...prefs.bindings };
                  delete bindings[scope];
                  submit({ ...prefs, bindings });
                }}
              >
                跟随全局
              </button>
            )}
          </div>
        </aside>
        <div className="wb-canvas">
          <div className="wb-map">
            {region("left")}
            {region("dashboard")}
            {region("right")}
            {region("bottom")}
            {region("statusbar")}
          </div>
        </div>
        <aside>
          <h3>卡片设置</h3>
          {picked && !picked.hidden ? (
            <>
              <div className="wb-identity">
                <Glyph id={picked.widget} />
                {title(picked)}
              </div>
              <label>
                显示名称
                <input
                  maxLength={48}
                  placeholder={spec?.title}
                  value={picked.title}
                  onChange={(e) => patch({ title: e.target.value })}
                />
              </label>
              {spec && (
                <>
                  <label>
                    停靠区域
                    <select
                      value={picked.zone}
                      disabled={pinned}
                      onChange={(e) => move(picked, spec, { zone: e.target.value as Zone })}
                    >
                      {zones
                        .filter((z) => allowed(spec, z).length)
                        .map((z) => (
                          <option key={z} value={z}>
                            {zoneTitle[z]}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label>
                    显示方式
                    <select
                      disabled={pinned}
                      value={
                        allowed(spec, picked.zone).includes(picked.mode) ? picked.mode : allowed(spec, picked.zone)[0]
                      }
                      onChange={(e) => patch({ mode: e.target.value as Mode })}
                    >
                      {allowed(spec, picked.zone).map((m) => (
                        <option key={m} value={m}>
                          {modeTitle[m]}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              )}
              {!pinned && (
                <>
                  {(picked.zone === "dashboard" || picked.zone === "bottom") && (
                    <Range
                      title="卡片宽度"
                      value={(resize ?? picked).width}
                      min={3}
                      max={12}
                      onChange={(width) => patch({ width })}
                    />
                  )}
                  {picked.zone !== "statusbar" && (
                    <Range
                      title="卡片高度"
                      value={(resize ?? picked).height}
                      min={100}
                      max={800}
                      onChange={(height) => patch({ height })}
                    />
                  )}
                </>
              )}
              <div className="wb-actions">
                <button title="前移" disabled={pinned} onClick={() => shift(-1)}>
                  <ArrowUp size={15} />
                </button>
                <button title="后移" disabled={pinned} onClick={() => shift(1)}>
                  <ArrowDown size={15} />
                </button>
                <button
                  title={pinned ? "取消固定" : "固定"}
                  aria-pressed={pinned}
                  onClick={() => patch({ pinned: !pinned })}
                >
                  <Pin size={15} />
                </button>
                <button title="复制卡片" disabled={!spec} onClick={() => spec && add(spec, undefined, picked)}>
                  <Copy size={15} />
                </button>
                <button title="隐藏" disabled={pinned} onClick={() => patch({ hidden: true })}>
                  <EyeOff size={15} />
                </button>
                <button title="移除卡片" disabled={pinned} onClick={() => remove(picked)}>
                  <Trash2 size={15} />
                </button>
              </div>
            </>
          ) : (
            <small>选择一张卡片进行设置</small>
          )}
          <hr />
          <h3>区域尺寸</h3>
          <Range
            title="右侧栏宽度"
            value={layout.rightWidth}
            min={220}
            max={480}
            onChange={(rightWidth) => update({ rightWidth })}
          />
          <Range
            title="底部高度"
            value={layout.bottomHeight}
            min={120}
            max={420}
            onChange={(bottomHeight) => update({ bottomHeight })}
          />
        </aside>
      </div>
      {json !== null && (
        <div className="wb-transfer">
          <div className="wb-actions">
            <b>布局 JSON</b>
            <span className="wb-spacer" />
            <button
              title="关闭"
              onClick={() => {
                setError("");
                setJSON(null);
              }}
            >
              <X size={16} />
            </button>
          </div>
          <textarea
            aria-label="布局 JSON"
            value={json}
            placeholder="在这里粘贴布局 JSON"
            onChange={(e) => setJSON(e.target.value)}
            onFocus={(e) => e.target.select()}
          />
          {error && <small role="alert">{error}</small>}
          <div className="wb-actions">
            <button onClick={() => navigator.clipboard?.writeText(json).catch(() => setError("请选中文本手动复制"))}>
              复制
            </button>
            <button
              className="primary"
              onClick={() => {
                try {
                  const imported = decode(json);
                  clone(resolveLayout(imported, ""));
                } catch {
                  setError("布局数据无效或版本不兼容");
                }
              }}
            >
              作为新布局导入
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
