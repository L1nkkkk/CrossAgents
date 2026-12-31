// ```mermaid blocks in replies and documents render as diagrams. mermaid is large, so it loads on
// the first diagram only (its own chunk). A block that does not parse yet (a reply still streaming,
// or a mistake) shows as source, and the source is always one click away.

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import "./mermaid.css";

type Mermaid = typeof import("mermaid").default;
let loading: Promise<Mermaid> | undefined;
let configured: string | undefined;
let seq = 0;

// Colour aligned rows (or columns) together, without assigning meaning to labels
// or modifying the author's custom shapes, classes or source.
function accentFlowchart(root: HTMLDivElement, source: string) {
  const chart = root.querySelector("svg.flowchart");
  if (!chart) return;
  const direction = source.match(/^\s*(?:flowchart|graph)\s+(LR|RL|BT|TD|TB)\b/im)?.[1].toUpperCase();
  const horizontal = direction === "LR" || direction === "RL";
  const sign = direction === "RL" || direction === "BT" ? -1 : 1;
  const nodes = Array.from(chart.querySelectorAll<SVGGElement>("g.node.default")).flatMap(node => {
    const box = node.querySelector<SVGRectElement>(":scope > rect.basic");
    if (!box || box.hasAttribute("rx") || box.style.fill || box.style.stroke || node.classList.length > 2) return [];
    const transforms = node.transform.baseVal;
    if (!transforms.numberOfItems) return [];
    const pos = transforms.getItem(0).matrix;
    return [{ node, box, rank: Math.round(sign * (horizontal ? pos.e : pos.f)) }];
  });
  const ranks = Array.from(new Set(nodes.map(n => n.rank))).sort((a, b) => a - b);
  for (const { node, box, rank } of nodes) {
    node.dataset.tone = rank === ranks[0] ? "first" : rank === ranks.at(-1) ? "last"
      : ranks.length > 3 && rank === ranks[1] ? "second" : "middle";
    box.setAttribute("rx", "10");
    box.style.fill = "var(--graph-fill)";
    box.style.stroke = "var(--graph-border)";
  }
}

/** The applied theme: `<html data-theme>`, which changes on a choice or a system switch. */
function useAppliedDark() {
  return useSyncExternalStore(
    (onChange) => {
      const obs = new MutationObserver(onChange);
      obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      return () => obs.disconnect();
    },
    () => document.documentElement.dataset.theme === "dark",
  );
}

async function renderSvg(source: string, dark: boolean): Promise<string> {
  loading ??= import("mermaid").then((m) => m.default);
  const mermaid = await loading;
  const theme = dark ? "dark" : "default";
  if (configured !== theme) {
    const css = getComputedStyle(document.documentElement);
    mermaid.initialize({
      startOnLoad: false,
      // Labels are sanitized and click handlers / scripts in the diagram are refused.
      securityLevel: "strict",
      theme,
      look: "classic",
      themeVariables: { lineColor: dark ? "#8395ad" : "#7689a5" },
      flowchart: {
        wrappingWidth: 280, minNodeWidth: 88, padding: 14,
        nodeSpacing: 36, rankSpacing: 48, curve: "basis",
      },
      fontFamily: css.getPropertyValue("--font-sans").trim() || undefined,
    });
    configured = theme;
  }
  await mermaid.parse(source);
  const { svg } = await mermaid.render(`mermaid-${++seq}`, source);
  return svg;
}

export function MermaidBlock({ text, managed = false }: { text: string; managed?: boolean }) {
  const dark = useAppliedDark();
  const [svg, setSvg] = useState<string>();
  const [error, setError] = useState<string>();
  const [showSource, setShowSource] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (host.current) accentFlowchart(host.current, text);
  }, [svg, showSource, text]);

  useEffect(() => {
    let live = true;
    // While a reply streams the text changes often; wait for it to settle.
    const timer = setTimeout(() => {
      renderSvg(text, dark).then(
        (out) => {
          if (!live) return;
          setSvg(out);
          setError(undefined);
        },
        (e: unknown) => {
          if (!live) return;
          setSvg(undefined);
          setError(e instanceof Error ? e.message : String(e));
        },
      );
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [text, dark]);

  const diagram = svg && !showSource;
  return (
    <div className="mermaid-block">
      {svg && !managed && (
        <button className="mermaid-toggle" onClick={() => setShowSource((v) => !v)} title={showSource ? "显示图" : "显示源码"}>
          {showSource ? "图" : "源码"}
        </button>
      )}
      {diagram ? (
        <div ref={host} className="mermaid-diagram" dangerouslySetInnerHTML={{ __html: svg }} />
      ) : (
        <>
          {managed && <div className="preview-note" role="status">{error ? "流程图解析失败，已显示源码" : "正在绘制图表…"}</div>}
          <pre title={error ? `mermaid 没能画出来：${error}` : undefined}>{text}</pre>
        </>
      )}
    </div>
  );
}
