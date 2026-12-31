# CrossAgents Canvas 1.0.0

Canvas 在会话的 AI 正文中显示可操作图形。用户可以在消息里比较数据、拖动参数、逐步播放演示、旋转三维模型，也可以查看源码、放大和导出独立 HTML。

## 安装与体验

1. 桌面 0.4.0 先将界面更新到 #6 或更高版本。#5 可以打开示例页，但会话里仍显示代码。聊天内渲染可配合 Hub 0.4.14 使用。通过内置浏览器预览远程节点上的 HTML 文件需要将中心 Hub 更新到 0.4.15 或更高版本，更新后重新点开原文件链接。
2. 在「更多工具 → 插件中心」导入 [canvas-1.0.0.json](https://github.com/L1nkkkk/CrossAgents-releases/releases/download/plugin-canvas-v1.0.0/canvas-1.0.0.json)，核对四个文件并批准启用。现有 API 1 本地包采用内容指纹审批，没有发布者签名。扩展没有后台进程或工具，不需要 Python。
3. 在扩展页面「Canvas 交互示例」切换 LOD、函数、数据、步骤和三维。展开「查看消息格式」可看到对应的代码块。
4. 启用后新建普通会话，尝试「用 Canvas 展示振幅对正弦波的影响，让我拖动振幅比较两条曲线」。插件用 `[[prompts]]` 为新建的 conversation 和 lead 会话补充格式说明。运行中的会话可以直接告诉模型使用下面的格式。模型是否按格式输出取决于厂商和上下文。
5. PWA 更新到 0.4.1 或更高版本后即可渲染历史消息。手机不加载 Hub 上的扩展脚本，桌面插件的启停不会关闭 PWA 内置渲染。更新手机端渲染能力需要重新构建、部署 PWA。只有在 Hub 启用插件后，新会话才自动得到输出规范。

## 消息示例

让模型使用以下围栏回复。用户输入、思考过程和未闭合围栏不会渲染为 Canvas。

```ca-canvas
{"type":"lod","value":4.125}
```

```ca-canvas
{
  "type": "plot",
  "title": "振幅与正弦波",
  "min": -6, "max": 6,
  "controls": [{"id":"a","label":"振幅","min":0,"max":3,"step":0.05,"value":1.5}],
  "series": [{"expr":"a*sin(x)"},{"expr":"sin(x)"}]
}
```

| type | 用途 | 操作 |
| --- | --- | --- |
| lod | F0 为 1024²，F10 为 1² 的 Pure / Ramp05 固定示意 | 拖动 LOD 或点击整数刻度，比较相邻层权重 |
| chart | 折线图与分组柱状图 | 选取数据点、显隐系列，最少保留一条 |
| plot | 以 x 为自变量的函数 | 拖动参数，读取函数值 |
| scene | 图形、文字和连线组成的参数图解或分步动画 | 拖动参数，单步、播放、暂停或调速 |
| mesh | 顶点和边组成的三维线框，可附三角面 | 拖动旋转、缩放，按需开启 WebGL 表面，不可用时保留线框 |

详细参数和限制见 [prompt.md](../extensions/canvas/prompt.md)。LOD 图中的有效层数量按正权重统计，未测量实际 GPU 访存。示例页训练数据为演示数据。

## 渲染边界

- 桌面扩展通过 `ca.replies.register({title,render})` 注册自己的 `ca-<扩展名>` 代码围栏，不能覆盖普通代码、HTML、Mermaid 或其他扩展的围栏。注册仅在激活成功后可见。关闭、切换快照、启动失败和安全模式都会保留文本回退。
- `render({text,state})` 取得单个已闭合代码块及其临时 Map。源码、放大和预览共用同一份交互状态。切换会话、内容或扩展版本可能重置。状态不会写入 Hub、历史消息或给模型的上下文。导出包含原始图形说明及渲染器，从初始值开始。
- 审批通过的桌面插件代码具备当前桌面的权限。Canvas 只将模型输出解析为声明式 JSON。Shadow DOM 隔离样式。消息不提供可执行脚本、着色器、任意 HTML、网络地址或文件路径。WebGL 使用固定着色器，须用户点击才创建上下文。导出页面可离线使用，保留原始数据，分享前请核对内容。
- 限制单块长度为 65,536 个 JS 字符单元，最多六个参数、六条曲线、每系列 512 点、单表达式 80 个词元、60 帧、总计 800 个图形、512 个三维顶点、1,024 条边和 1,024 个三角面。切换或卸载时停止动画，清理观察器与 GPU 上下文。格式错误时可切换源码排查。

## 构建和回归

在仓库根目录执行。打包目标需要是新文件。浏览器用例需要本机 Chrome 及桌面和 PWA 的开发依赖。

```powershell
npm --prefix apps/gui run typecheck
npm --prefix apps/gui test
npm --prefix apps/gui run build
npm --prefix apps/gui run test:browser -- --ui
npm --prefix apps/mobile-web test
npm --prefix apps/mobile-web run build
npm --prefix apps/mobile-web run test:pwa
node scripts/canvas/browser.mjs
node scripts/package-extension.mjs extensions/canvas target/canvas-1.0.0.json
python3 -B scripts/canvas/hub_smoke.py target/release/crossagents-hub.exe target/canvas-1.0.0.json
```

浏览器用例使用真实桌面回复组件、扩展宿主和 PWA Markdown 组件，配合本地测试会话。独立 Hub 测试通过临时目录和动态端口验证审批、提示分组和资源读取，不接入生产 Hub 或真实模型。
