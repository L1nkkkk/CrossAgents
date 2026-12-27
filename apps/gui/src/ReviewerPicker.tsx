import type { Agent } from "@bindings/Agent";
import { Avatar, sessionLabel, VendorMark } from "./components";
import { t } from "./lib/i18n";
import { prettyModel, vendorLabel } from "./lib/models";
import { cursorMode, reasoningModels, usesVariantReasoning } from "./lib/reasoning";
import { reviewEntry, type ReviewCatalog, type Reviewer } from "./lib/workReview";
import { ChipMenu, type MenuItem } from "./menu";
import { ReasoningPicks } from "./reasoningPicks";

export function ReviewerPicker({ catalog, sessions, value, onChange, optional, plan }: {
  catalog: ReviewCatalog;
  sessions: { agent: Agent; blocked?: string }[];
  value?: Reviewer;
  onChange: (choice?: Reviewer) => void;
  optional?: boolean;
  plan?: { label: string; original: string; reset: () => void; fallback?: string; useDefault: () => void; isDefault: boolean };
}) {
  const chosen = value?.kind === "session" ? sessions.find((s) => s.agent.id === value.id) : undefined;
  const entry = reviewEntry(catalog, value);
  const items: MenuItem[] = [];
  if (plan) {
    items.push({ kind: "item", key: "original", label: "按原计划 · " + plan.original, on: !value && !plan.isDefault, onPick: plan.reset });
    if (plan.fallback) items.push({ kind: "item", key: "default", label: plan.fallback, on: plan.isDefault, onPick: plan.useDefault });
  }
  if (optional) items.push({ kind: "item", key: "none", label: t("home.notUsed"), on: !value, onPick: () => onChange() });
  if (sessions.length) items.push({ kind: "header", key: "sessions", label: "已有会话" });
  for (const { agent, blocked } of sessions) {
    items.push({
      kind: "item", key: agent.id, label: sessionLabel(agent), icon: <Avatar agent={agent} size={16} />,
      sub: blocked || [agent.archived_at && "恢复会话", prettyModel(agent.model || agent.plugin), agent.topic].filter(Boolean).join(" · "),
      searchText: [agent.name, agent.topic, agent.plugin, agent.model].join(" "),
      on: agent.id === chosen?.agent.id, disabled: !!blocked,
      onPick: () => onChange({ kind: "session", id: agent.id }),
    });
  }
  for (const group of catalog) {
    const { plugin, login, blocked } = group;
    const title = [vendorLabel(plugin.name, plugin), login?.label || login?.id].filter(Boolean).join(" · ");
    const key = JSON.stringify([plugin.name, login?.id]);
    items.push({ kind: "header", key, label: "新会话 · " + title });
    const current = entry === group && value?.kind === "model" ? value.model : undefined;
    for (const model of reasoningModels(plugin, plugin.models, current)) {
      items.push({
        kind: "item", key: key + model, label: prettyModel(usesVariantReasoning(plugin) ? cursorMode(model).base : model),
        icon: <VendorMark plugin={plugin} size={15} />, sub: blocked ? t(blocked.key) : model,
        searchText: title + " " + model, disabled: !!blocked, on: current === model,
        onPick: () => onChange({ kind: "model", plugin: plugin.name, model, account: login?.id }),
      });
    }
  }
  const label = chosen ? sessionLabel(chosen.agent)
    : entry && value?.kind === "model" ? [prettyModel(value.model), entry.login?.label || entry.login?.id].filter(Boolean).join(" · ")
    : value ? "请重新选择" : plan?.label ?? (optional ? t("home.notUsed") : "选择审核模型或会话");
  return (
    <div className={plan ? "who-pick" : "row"}>
      <ChipMenu title="审核模型或会话" label={label} items={items} searchable searchPlaceholder="搜索模型、账号或会话…"
        align={plan ? "right" : undefined} menuClassName={plan ? "who-pick-menu" : undefined}
        icon={chosen ? <Avatar agent={chosen.agent} size={16} /> : entry ? <VendorMark plugin={entry.plugin} size={15} /> : undefined} />
      {value?.kind === "model" && entry && !entry.blocked && (
        <ReasoningPicks plugin={entry.plugin} model={value.model} effort={value.effort}
          onChange={(model, effort) => model && onChange({ ...value, model, effort })} />
      )}
      {(entry?.blocked || chosen?.blocked) && <span className="small danger">{entry?.blocked ? t(entry.blocked.key) : chosen?.blocked}</span>}
    </div>
  );
}
