import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { useWorkspaces, useSelectedWorkspace } from "../workspace";
import { useQuestions } from "../questions";
import { useQuota } from "../views/Quota";
import { useExtensions } from "../extensions/defaults";
import type { PageRegistration } from "../extensions/host";
import {
  allowed,
  choose,
  decode,
  initialLayouts,
  modes,
  resolveLayout,
  zones,
  type Layout,
  type Mode,
  type Preferences,
  type Spec,
  type Zone,
} from "../lib/workbench";
import { wsKey, homeOf, isChat } from "../lib/projectView";
import { Editor } from "./Editor";
import { SessionSources } from "../sessionSources";
import "./workbench.css";

const KEY = "crossagents.workbench.v1";
export type Widget = Spec & { page?: PageRegistration; href: string; origin: string; initial?: Zone };
export const pageHref = (page: PageRegistration) =>
  "#/ext/" + encodeURIComponent(page.extension) + "/" + encodeURIComponent(page.id);
export const pageKey = (page: PageRegistration) => "ext:" + page.extension + "/" + page.id;
function registry(pages: ReadonlyMap<string, PageRegistration>) {
  const out = new Map<string, Widget>();
  function builtIn(key: string, title: string, href: string) {
    out.set(key, { key, title, href, locations: zones, modes: ["mini", "compact", "standard"], origin: "系统" });
  }
  builtIn("work", "Work 进度", "#/works");
  builtIn("approvals", "待审批中心", "#/works");
  builtIn("quota", "模型额度", "#/usage");
  for (const page of pages.values()) {
    const def = page.widget;
    const key = pageKey(page);
    const views: Mode[] = def
      ? modes.filter((mode) => !!def.views[mode])
      : page.sidebar
        ? ["compact", "full"]
        : ["full"];
    out.set(key, {
      key,
      title: page.label,
      page,
      href: pageHref(page),
      origin: page.extension,
      locations:
        def?.locations ?? (page.sidebar ? ["dashboard", "left", "right", "bottom"] : ["dashboard", "right", "bottom"]),
      modes: views,
      initial: def?.defaultLocation ?? (page.sidebar ? "left" : undefined),
    });
  }
  return out;
}

// Previous sidebar extensions keep a place until the person makes an explicit choice.
export function withDefaults(layout: Layout, catalog: Map<string, Widget>): Layout {
  const slots = [...layout.slots];
  for (const w of catalog.values()) {
    if (
      !w.initial ||
      layout.dismissed?.includes(w.key) ||
      slots.some((s) => s.widget === w.key) ||
      layout.id === "focus"
    )
      continue;
    const mode = allowed(w, w.initial)[0];
    if (!mode || slots.length >= 48) continue;
    let i = 0;
    while (slots.some((s) => s.id === "auto-" + i)) i++;
    slots.push({
      id: "auto-" + i,
      widget: w.key,
      zone: w.initial,
      mode,
      title: "",
      width: 6,
      height: 210,
      hidden: false,
      pinned: false,
      folded: false,
    });
  }
  return slots.length === layout.slots.length ? layout : { ...layout, slots };
}
function read() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw !== null) return { prefs: decode(raw), notice: "" };
    const prefs = initialLayouts();
    const old = JSON.parse(localStorage.getItem("crossagents.sidebar.foldedPages") ?? "[]");
    if (Array.isArray(old) && old.includes("#/ext/node-monitor/overview")) prefs.layouts[0].slots.at(-1)!.folded = true;
    return { prefs, notice: "" };
  } catch {
    return { prefs: initialLayouts(), notice: "未能读取布局，暂用默认布局。" };
  }
}
type Session = {
  projects: ReturnType<typeof useWorkspaces>;
  questions: ReturnType<typeof useQuestions>;
  quota: ReturnType<typeof useQuota>;
  prefs: Preferences;
  layout: Layout;
  project: string;
  catalog: Map<string, Widget>;
  notice: string;
  edit: () => void;
  editing: boolean;
  persist: (prefs: Preferences) => boolean;
  change: (id: string) => void;
  update: (layout: Layout) => void;
};
const Context = createContext<Session | null>(null);
export function useBoard() {
  const session = useContext(Context);
  if (!session) throw Error("缺少工作台上下文");
  return session;
}
export function Workbench({ route, children }: { route: string[]; children: ReactNode }) {
  const projects = useWorkspaces(),
    questions = useQuestions(),
    quota = useQuota();
  const pages = useExtensions().pages;
  const catalog = useMemo(() => registry(pages), [pages]);
  const [{ prefs, notice }, setState] = useState(read);
  const [editing, setEditing] = useState(false);
  const workspace = useSelectedWorkspace();
  const [section, id] = route;
  const agent = section === "s" ? projects.agents.data?.find((a) => a.id === id || a.name === id) : undefined;
  const run = projects.tree.data?.find((d) =>
    section === "runs" ? d.run.id === id : (section === "work" || section === "works") && !!id && d.run.work_id === id,
  );
  const project =
    section === "w" && id
      ? wsKey(id)
      : agent && !isChat(agent)
        ? wsKey(homeOf(agent))
        : run
          ? wsKey(run.run.repo)
          : !section
            ? workspace
            : "";
  const layout = withDefaults(resolveLayout(prefs, project), catalog);
  function persist(next: Preferences) {
    try {
      const raw = JSON.stringify(next);
      const verified = decode(raw);
      localStorage.setItem(KEY, JSON.stringify(verified));
      setState({ prefs: verified, notice: "" });
      return true;
    } catch {
      setState({ prefs, notice: "保存失败。请检查本机存储空间、布局名称和模块数量。" });
      return false;
    }
  }
  const board: Session = {
    projects,
    questions,
    quota,
    catalog,
    prefs,
    layout,
    notice,
    project,
    editing,
    persist,
    edit: () => setEditing(true),
    change: (id) => persist(choose(prefs, id, project)),
    update: (next) => persist({ ...prefs, layouts: prefs.layouts.map((l) => (l.id === next.id ? next : l)) }),
  };
  return (
    <Context.Provider value={board}>
      <SessionSources.Provider value={{ agents: projects.agents, tree: projects.tree, questions }}>
        {children}
      </SessionSources.Provider>
      {editing && <Editor close={() => setEditing(false)} />}
    </Context.Provider>
  );
}
