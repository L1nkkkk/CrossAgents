import { mountCanvas } from "./runtime.js";

export function activate(ca) {
  const h = ca.createElement;
  const samples = [
    ["LOD", { type: "lod", value: 4.125 }],
    [
      "函数",
      {
        type: "plot",
        title: "振幅与正弦波",
        min: -6,
        max: 6,
        controls: [{ id: "a", label: "振幅", min: 0, max: 3, value: 1.5, step: 0.05 }],
        series: [{ expr: "a*sin(x)" }, { expr: "sin(x)" }],
      },
    ],
    [
      "数据",
      {
        type: "chart",
        title: "示例 · 训练损失",
        labels: ["1", "2", "3", "4", "5", "6"],
        series: [
          { name: "训练", values: [1.2, 0.87, 0.65, 0.51, 0.32, 0.23] },
          { name: "验证", values: [1.3, 0.91, 0.72, 0.58, 0.57, 0.64] },
        ],
      },
    ],
    [
      "步骤",
      {
        type: "scene",
        title: "冒泡排序 · 一轮比较",
        width: 360,
        height: 154,
        frames: [
          [3, 2, 1],
          [2, 3, 1],
          [2, 1, 3],
        ].map((values, i) => ({
          note: ["初始顺序", "交换前两个元素", "最大元素移到末尾"][i],
          items: values.flatMap((v, j) => [
            { kind: "rect", at: [41 + j * 102, 116 - v * 32, 74, v * 32], color: v - 1 },
            { kind: "text", at: [78 + j * 102, 133], text: String(v) },
          ]),
        })),
      },
    ],
    ["三维", { type: "mesh", title: "立方体的透视投影" }],
  ];
  function Canvas({ text, state }) {
    const ref = ca.useRef(null);
    ca.useEffect(() => mountCanvas(ref.current, text, state), [text, state]);
    return h("div", { ref, style: { minWidth: 0 } });
  }
  function Gallery() {
    const [active, select] = ca.useState(0);
    const text = JSON.stringify(samples[active][1]);
    return h(
      "div",
      null,
      h(
        "p",
        null,
        ca.replies
          ? "示例数据 · 从新会话开始，可以让 AI 直接在回复中生成交互图。"
          : "当前界面只支持示例预览，请先更新桌面界面包。",
      ),
      h(
        "div",
        { style: { display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 12 } },
        samples.map(([name], i) =>
          h(
            "button",
            { type: "button", key: name, className: active === i ? "primary" : "", onClick: () => select(i) },
            name,
          ),
        ),
      ),
      h(Canvas, { key: active, text }),
      h(
        "details",
        null,
        h("summary", null, "查看消息格式"),
        h(
          "pre",
          { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } },
          "```ca-canvas\n" + text + "\n```",
        ),
      ),
    );
  }
  ca.pages.register({ id: "gallery", label: "Canvas 交互示例", render: () => h(Gallery) });
  ca.replies?.register({ title: "Canvas", render: (props) => h(Canvas, props) });
}
