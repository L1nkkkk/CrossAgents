// Model and reasoning effort in a conversation's composer: switch either between turns,
// with favorite models hoisted to the top and reasoning effort docked inside the model popup
// (plus Ctrl+Shift+M / Cmd+Shift+M to open the picker from anywhere in the session).

import { useEffect, useState } from "react";
import type { Agent } from "@bindings/Agent";
import { api, ApiError, errorText } from "./api";
import { VendorMark } from "./components";
import { accountNodeId, useNodePlugins } from "./nodes";
import { favoriteKey, toggleFavorite, useModelFavorites } from "./lib/modelFavorites";
import { accountOf, effortLabel, effortOf, prettyModel } from "./lib/models";
import { modelDisplay } from "./lib/modelDisplay";
import { cursorMode, modelReasoningOf, reasoningModels, usesVariantReasoning } from "./lib/reasoning";
import {
  catalogForAgent,
  effortAfterDefaultPick,
  effortAfterModelPick,
  findModel,
  modelSearchText,
  modelSubText,
  validateSelection,
} from "./lib/accountCatalog";
import {
  currentCatalogRefresh,
  requestCatalogRefresh,
  useCatalogRefresh,
  vendorCatalogBlockReason,
} from "./lib/catalogSync";
import { selectionGateProblem } from "./lib/selectionGate";
import { retryVendorCatalog } from "./hub";
import { selectionActionError } from "./lib/vendorSources";
import { useQuota } from "./views/Quota";
import { ChipMenu, type MenuItem } from "./menu";

export function ModelEffortPicks({ agent }: { agent: Agent }) {
  const plugins = useNodePlugins(agent.node);
  const [error, setError] = useState<string>();
  const [openSignal, setOpenSignal] = useState(0);
  const favorites = useModelFavorites();
  const quota = useQuota();
  const catalogRefresh = useCatalogRefresh();
  const agentNode = accountNodeId(agent);
  const nodeAccounts = (quota.data?.accounts ?? []).filter((a) => accountNodeId(a) === agentNode);
  const account = accountOf(agent);
  const display = (m: string) => modelDisplay(agent.plugin, m, nodeAccounts, account);
  const plugin = plugins.data?.find((p) => p.name === agent.plugin);
  const accountsLoaded = quota.data !== undefined;
  const vendorBlock = vendorCatalogBlockReason(agent.plugin, plugin?.model_revision, catalogRefresh);
  const view = catalogForAgent(plugin, agent, account, nodeAccounts, { accountsLoaded });
  const info = view?.reasoning ?? plugin;
  const models = view ? view.models.map((m) => m.id) : [];
  const effort = effortOf(agent.config);
  const problem = validateSelection(view, agent.model, effort);
  const savedModel = findModel(view, agent.model);
  // Old/unknown catalogs may still hold an unenumerated custom ID; keep it pickable for compat.
  const offeredModels =
    agent.model && !problem && !models.includes(agent.model)
      ? [agent.model, ...models]
      : models;
  const reasoning = modelReasoningOf(info, offeredModels, savedModel || !problem ? agent.model : undefined, problem ? "" : effort ?? "");
  const variantPlugin = usesVariantReasoning(info);
  const activeEffort = reasoning.kind === "effort" ? reasoning.activeEffort : undefined;
  const staleEffort = problem?.code === "unsupported-effort" && effort ? effortLabel(effort) : undefined;
  const label = reasoning.tag ?? staleEffort;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "m") {
        e.preventDefault();
        setOpenSignal((n) => n + 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const apply = (model: string | null, next?: string) => {
    const blocked = selectionGateProblem(
      {
        plugins: plugins.data,
        ...(plugins.error ? { pluginsError: plugins.error } : {}),
        accounts: quota.data?.accounts,
        ...(quota.error ? { quotaError: quota.error } : {}),
        refresh: currentCatalogRefresh(),
        node: agent.node,
      },
      agent.plugin,
    );
    if (blocked) {
      setError(blocked);
      return Promise.resolve();
    }
    return api.setModel(agent.id, model, next).then(
      () => setError(undefined),
      (err) => {
        setError(selectionActionError(errorText(err), err instanceof ApiError ? err.status : undefined));
        if (err instanceof ApiError && err.status === 409) void requestCatalogRefresh();
      },
    );
  };

  const pickModel = (m: string | null) => {
    const nextProblem = validateSelection(view, m, undefined);
    if (nextProblem) {
      setError(nextProblem.reason);
      return;
    }
    const nextMeta = m ? findModel(view, m) : undefined;
    // A new explicit pick clears an effort only when the new model's restriction is known and
    // excludes it. Resetting to the plugin default only clears it when the vendor's effort list
    // is explicitly known and excludes it; a missing capability field keeps the current effort.
    const clearEffort = m
      ? effortAfterModelPick(effort, nextMeta)
      : effortAfterDefaultPick(effort, Array.isArray(info?.efforts) ? info.efforts : undefined);
    void apply(m, clearEffort);
  };

  const list = reasoningModels(info, offeredModels, savedModel || !problem ? agent.model : undefined);
  const toItem = (m: string, prefix = ""): MenuItem => {
    const meta = findModel(view, m);
    const fkey = favoriteKey(agent.plugin, m, account);
    return {
      kind: "item",
      key: `${prefix}${m}`,
      label: variantPlugin ? prettyModel(cursorMode(m).base) : meta?.name ?? display(m).label,
      sub: meta ? modelSubText(meta) : m,
      searchText: meta ? modelSearchText(meta) : display(m).description ?? undefined,
      icon: <VendorMark plugin={info ?? agent.plugin} size={14} />,
      on: agent.model === m,
      starred: favorites.has(fkey),
      onToggleStar: () => toggleFavorite(fkey),
      onPick: () => pickModel(m),
    };
  };
  const favModels = list.filter((m) => favorites.has(favoriteKey(agent.plugin, m, account)));
  const modelItems: MenuItem[] = [
    ...(favModels.length > 0 ? [{ kind: "header", key: "h-fav", label: "常用模型" } satisfies MenuItem, ...favModels.map((m) => toItem(m, "fav/"))] : []),
    ...(favModels.length > 0 ? [{ kind: "header", key: "h-all", label: "全部模型" } satisfies MenuItem] : []),
    ...(view && view.known && !view.models.length
      ? [{
          kind: "item",
          key: "empty",
          label: view.problem ?? "没有可用模型",
          sub: view.problem ? "请重新选择账号或模型" : "该登录已确认没有可用模型",
          disabled: true,
          onPick: () => undefined,
        } satisfies MenuItem]
      : []),
    ...list.map((m) => toItem(m)),
    { kind: "item", key: "", label: "插件默认", sub: "由 CLI 自己决定", on: !agent.model, onPick: () => pickModel(null) },
  ];

  const allowEffort = !problem || problem.code === "unsupported-effort";
  const effortFooter = !allowEffort
    ? undefined
    : reasoning.kind === "variants" ? (
      <>
        <span className="menu-footer-label">推理强度</span>
        <div className="effort-pills">
          {reasoning.variants.map((v) => (
            <button
              key={v.model}
              type="button"
              className={`effort-pill ${v.active ? "on" : ""}`}
              title={v.model}
              onClick={() => {
                const nextProblem = validateSelection(view, v.model, undefined);
                if (nextProblem) return setError(nextProblem.reason);
                void apply(v.model, "");
              }}
            >
              {v.label}
            </button>
          ))}
        </div>
      </>
    ) : reasoning.kind === "effort" ? (
      <>
        <span className="menu-footer-label">推理强度</span>
        <div className="effort-pills">
          <button type="button" className={`effort-pill ${!activeEffort ? "on" : ""}`} onClick={() => void apply(agent.model, "")}>
            默认
          </button>
          {reasoning.levels.map((l) => (
            <button
              key={l.value}
              type="button"
              className={`effort-pill ${activeEffort === l.value ? "on" : ""}`}
              onClick={() => void apply(agent.model, l.value)}
            >
              {l.label}
            </button>
          ))}
        </div>
      </>
    ) : effort ? (
      <>
        <span className="menu-footer-label">推理强度</span>
        <div className="effort-pills">
          <button type="button" className="effort-pill on" onClick={() => void apply(agent.model, "")}>
            {savedModel?.effortKnown ? "清除不支持的档位" : "默认"}
          </button>
        </div>
      </>
    ) : undefined;

  const modelLabel = agent.model
    ? savedModel
      ? variantPlugin
        ? prettyModel(cursorMode(agent.model).base)
        : savedModel.name
      : variantPlugin
        ? prettyModel(cursorMode(agent.model).base)
        : display(agent.model).label
    : "插件默认";
  const visibleError = problem?.reason ?? (error ? `${error}` : undefined);

  return (
    <>
      <ChipMenu
        icon={<VendorMark plugin={info ?? agent.plugin} size={13} />}
        label={label ? `${modelLabel} · ${label}` : modelLabel}
        title={`模型：${agent.model ?? "插件默认"}${label ? ` · 推理 ${label}` : ""}${problem ? ` · ${problem.reason}` : ""} · 下一轮起生效（Ctrl+Shift+M）`}
        items={modelItems}
        searchable
        searchPlaceholder="搜索模型名称、别名或 ID…"
        footer={effortFooter}
        openSignal={openSignal}
        up
      />
      {visibleError && (
        <span className="chip danger" title={visibleError} role="alert">
          {problem ? "需重选" : "切换失败"}
        </span>
      )}
      {visibleError && <span className="small danger" role="alert" style={{ display: "block" }}>{visibleError}</span>}
      {catalogRefresh.pending && <span className="small dim" role="status">模型目录刷新中，请稍候…</span>}
      {catalogRefresh.phase === "failed" && (
        <span className="small danger" role="alert">
          <button className="ghost small" type="button" onClick={() => void requestCatalogRefresh()}>
            重试刷新模型目录
          </button>
        </span>
      )}
      {vendorBlock && !catalogRefresh.pending && catalogRefresh.phase !== "failed" && (
        <span className="small danger" role="alert">
          {vendorBlock}{" "}
          <button className="ghost small" type="button" onClick={() => void retryVendorCatalog()}>
            重新同步
          </button>
        </span>
      )}
    </>
  );
}
