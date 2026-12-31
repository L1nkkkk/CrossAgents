// Only declarative placements cross the storage / import boundary. Never store plugin code or Hub data.
export const zones = ["dashboard", "left", "right", "bottom", "statusbar"] as const;
export type Zone = (typeof zones)[number];
export const modes = ["mini", "compact", "standard", "full"] as const;
export type Mode = (typeof modes)[number];
export const zoneTitle: Record<Zone, string> = {
  dashboard: "工作台",
  left: "左侧栏",
  right: "右侧栏",
  bottom: "底部",
  statusbar: "状态栏",
};
export const modeTitle: Record<Mode, string> = { mini: "极简", compact: "紧凑", standard: "标准", full: "完整" };
export type Slot = {
  id: string;
  widget: string;
  zone: Zone;
  mode: Mode;
  title: string;
  width: number;
  height: number;
  folded: boolean;
  hidden: boolean;
  pinned: boolean;
};
export type Layout = {
  id: string;
  title: string;
  slots: Slot[];
  dismissed?: string[];
  rightWidth: number;
  bottomHeight: number;
};
export type Preferences = { version: 1; active: string; layouts: Layout[]; bindings: Record<string, string> };
export type Spec = { key: string; title: string; locations: readonly Zone[]; modes: readonly Mode[] };
export const monitorKey = "ext:node-monitor/overview";
const slot = (id: string, widget: string, zone: Zone, mode: Mode = "standard", width = 6, height = 300): Slot => ({
  id,
  widget,
  zone,
  mode,
  width,
  height,
  title: "",
  folded: false,
  hidden: false,
  pinned: false,
});
export function makeSlot(widget: string, zone: Zone, mode: Mode): Slot {
  return slot(crypto.randomUUID(), widget, zone, mode, zone === "bottom" ? 4 : 6, zone === "left" ? 200 : 300);
}
export const range = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
export function allowed(spec: Spec, zone: Zone): Mode[] {
  if (!spec.locations.includes(zone)) return [];
  const order: Mode[] =
    zone === "statusbar"
      ? ["mini"]
      : zone === "left"
        ? ["compact", "mini", "standard"]
        : zone === "right"
          ? ["compact", "standard", "full", "mini"]
          : ["standard", "compact", "full", "mini"];
  return order.filter((m) => spec.modes.includes(m));
}
export function place(items: Slot[], item: Slot, before?: string) {
  if (before === item.id) return items;
  const next = items.filter((s) => s.id !== item.id);
  const at = next.findIndex((s) => s.id === before && s.zone === item.zone);
  next.splice(at < 0 ? next.length : at, 0, item);
  return next;
}
export function relocate(items: Slot[], item: Slot, spec: Spec, zone: Zone, before?: string) {
  const choices = allowed(spec, zone);
  if (!choices.length || item.pinned) return items;
  const mode = zone === item.zone && choices.includes(item.mode) ? item.mode : choices[0];
  return place(items, { ...item, zone, mode, hidden: false }, before);
}
export function initialLayouts(): Preferences {
  const board = () => [
    slot("work", "work", "dashboard", "standard", 7),
    slot("approvals", "approvals", "dashboard", "standard", 5),
    slot("monitor", monitorKey, "dashboard", "standard", 7, 336),
    slot("quota", "quota", "dashboard", "standard", 5, 336),
  ];
  const layout = (id: string, title: string, extras: Slot[]): Layout => ({
    id,
    title,
    rightWidth: 284,
    bottomHeight: 210,
    slots: [...board(), ...extras],
  });
  return {
    version: 1,
    active: "default",
    bindings: {},
    layouts: [
      layout("default", "默认", [slot("left-monitor", monitorKey, "left", "compact", 6, 215)]),
      layout("develop", "开发", [
        slot("right-work", "work", "right", "compact", 6, 255),
        slot("right-approvals", "approvals", "right", "compact", 6, 220),
        slot("status-monitor", monitorKey, "statusbar", "mini"),
        slot("status-quota", "quota", "statusbar", "mini"),
      ]),
      layout("command", "指挥中心", [
        slot("left-approvals", "approvals", "left", "compact", 6, 180),
        slot("bottom-work", "work", "bottom", "compact", 4),
        slot("bottom-monitor", monitorKey, "bottom", "compact", 4),
        slot("bottom-quota", "quota", "bottom", "compact", 4),
      ]),
      layout("focus", "专注", []),
    ],
  };
}
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("布局格式无效或版本不兼容。");
}
const identifier = (s: unknown) =>
  typeof s === "string" && !["__proto__", "constructor", "prototype"].includes(s) && /^[a-zA-Z0-9_-]{1,96}$/.test(s);
const num = (n: unknown, min: number, max: number) =>
  typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;
const widgetKey = (s: unknown) =>
  typeof s === "string" &&
  /^(work|quota|approvals|ext:[a-z][a-z0-9-]*\/[^\x00-\x1f]{1,256})$/.test(s) &&
  s.length <= 360;
function parseLayout(obj: Layout): Layout {
  check(obj && identifier(obj.id) && typeof obj.title === "string" && obj.title.trim() && obj.title.length <= 48);
  check(
    Array.isArray(obj.slots) &&
      obj.slots.length <= 48 &&
      num(obj.rightWidth, 220, 480) &&
      num(obj.bottomHeight, 120, 420),
  );
  const ids = new Set<string>();
  const slots = obj.slots.map((s) => {
    check(s && identifier(s.id) && !ids.has(s.id));
    ids.add(s.id);
    check(widgetKey(s.widget));
    check(zones.includes(s.zone) && modes.includes(s.mode) && typeof s.title === "string" && s.title.length <= 48);
    check(
      num(s.width, 3, 12) &&
        num(s.height, 100, 800) &&
        [s.folded, s.hidden, s.pinned].every((v) => typeof v === "boolean"),
    );
    const { id, widget, zone, mode, title, width, height, folded, hidden, pinned } = s;
    return { id, widget, zone, mode, title, width, height, folded, hidden, pinned };
  });
  const dismissed = obj.dismissed;
  check(dismissed === undefined || (Array.isArray(dismissed) && dismissed.length <= 256 && dismissed.every(widgetKey)));
  return {
    id: obj.id,
    title: obj.title.trim(),
    slots,
    ...(dismissed ? { dismissed } : {}),
    rightWidth: obj.rightWidth,
    bottomHeight: obj.bottomHeight,
  };
}
export function decode(raw: string): Preferences {
  check(raw.length <= 512 * 1024);
  const input = JSON.parse(raw) as Preferences;
  check(input?.version === 1 && Array.isArray(input.layouts) && input.layouts.length && input.layouts.length <= 24);
  const layouts = input.layouts.map(parseLayout);
  const ids = new Set(layouts.map((l) => l.id));
  check(ids.size === layouts.length && ids.has(input.active));
  check(input.bindings && typeof input.bindings === "object" && !Array.isArray(input.bindings));
  const bindings = Object.entries(input.bindings);
  check(bindings.length <= 256 && bindings.every(([key, id]) => key.length > 0 && key.length <= 2048 && ids.has(id)));
  return { version: 1, active: input.active, layouts, bindings: Object.fromEntries(bindings) };
}
export function resolveLayout(p: Preferences, project: string) {
  const id = project && Object.hasOwn(p.bindings, project) ? p.bindings[project] : p.active;
  return p.layouts.find((l) => l.id === id) ?? p.layouts[0];
}
export function choose(p: Preferences, id: string, project: string): Preferences {
  if (!p.layouts.some((l) => l.id === id)) return p;
  return project && Object.hasOwn(p.bindings, project)
    ? { ...p, bindings: { ...p.bindings, [project]: id } }
    : { ...p, active: id };
}
// Exports intentionally exclude machine-specific workspace paths.
export function exportLayout(layout: Layout) {
  return JSON.stringify({ version: 1, layouts: [layout], active: layout.id, bindings: {} }, null, 2);
}
export function removeLayout(p: Preferences, id: string): Preferences {
  if (p.layouts.length <= 1) return p;
  const layouts = p.layouts.filter((l) => l.id !== id);
  return {
    ...p,
    layouts,
    active: p.active === id ? layouts[0].id : p.active,
    bindings: Object.fromEntries(Object.entries(p.bindings).filter(([, v]) => v !== id)),
  };
}
export type Draft<T> = { present: T; past: T[]; future: T[] };
export function draft<T>(layout: T): Draft<T> {
  return { present: layout, past: [], future: [] };
}
export function revise<T extends object>(d: Draft<T>, next: T | "undo" | "redo"): Draft<T> {
  if (next === "undo")
    return d.past.length ? { past: d.past.slice(0, -1), present: d.past.at(-1)!, future: [d.present, ...d.future] } : d;
  if (next === "redo")
    return d.future.length ? { past: [...d.past, d.present], present: d.future[0], future: d.future.slice(1) } : d;
  return next === d.present ? d : { past: [...d.past.slice(-39), d.present], present: next, future: [] };
}
