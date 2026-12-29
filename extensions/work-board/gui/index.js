// All grouping rules and rendering live in this optional extension.
export function lanes(runs) {
  return [
    ["待审批", ["awaiting_approval"]],
    ["需关注", ["paused", "failed"]],
    ["进行中", ["planning", "running"]],
  ].map(([label, states]) => [
    label,
    runs.filter((r) => states.includes(r.status)).sort((a, b) => b.updated_at.localeCompare(a.updated_at)),
  ]);
}

export function activate(ca) {
  const { createElement: h, useEffect, useState } = ca;
  function Board() {
    const [runs, setRuns] = useState();
    const [error, setError] = useState("");
    const [revision, refresh] = useState(0);
    useEffect(() => {
      let live = true,
        timer;
      ca.hub.request("GET", "/v1/runs").then(
        (data) => {
          if (live) {
            setError("");
            setRuns(data.runs);
          }
        },
        (e) => {
          if (live) setError(String(e));
        },
      );
      const stop = ca.events.on((e) => {
        if (/^(run|work)\./.test(e.type) && !timer) timer = setTimeout(() => refresh((v) => v + 1), 500);
      });
      return () => {
        live = false;
        clearTimeout(timer);
        stop();
      };
    }, [revision]);
    return h(
      "div",
      { className: "page-inner", style: { padding: 20, overflow: "auto" } },
      h("button", { className: "ghost small", onClick: () => refresh((v) => v + 1) }, "刷新"),
      error && h("p", { role: "alert" }, error),
      !runs && !error && "正在加载…",
      runs &&
        lanes(runs).map(([label, items]) =>
          h(
            "section",
            { key: label, className: "settings-section" },
            h("h2", null, label + " · " + items.length),
            !items.length && h("p", { className: "muted" }, "暂无任务"),
            items.map((r) =>
              h(
                "a",
                {
                  key: r.id,
                  className: "work-entry",
                  style: { display: "block", padding: "10px 0" },
                  href: r.work_id
                    ? "#/work/" + encodeURIComponent(r.work_id) + "/" + encodeURIComponent(r.id)
                    : "#/runs/" + encodeURIComponent(r.id),
                },
                h("strong", null, r.title),
                h("div", { className: "muted small" }, r.repo + " · " + new Date(r.updated_at).toLocaleString()),
              ),
            ),
          ),
        ),
    );
  }
  ca.pages.register({ id: "overview", label: "Work 看板", render: () => h(Board) });
}
