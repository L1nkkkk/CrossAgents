# 桌面工作台与卡片

## 使用

在桌面效率模式的左侧栏打开「工作台」。在对话中，点「工作台」旁或标题栏上的布局按钮，可以直接编辑当前布局。编辑器通过对话框覆盖当前页面，主会话、原有终端和浏览器工具停靠区继续挂载。

- 从模块库拖入卡片，或点加号。拖动卡片标题可换区或排序，拖右下角可调整大小。右侧设置也能选择区域、显示方式、排序、复制、固定、隐藏和移除。固定后先解除固定才能移动或移除。隐藏的卡片从左侧「已隐藏」恢复。
- 工作台和底部使用 12 列网格。侧栏中的卡片按内容收缩，高度设定为上限。窄窗口右栏从右边缘展开。底部和右侧可单独设定区域尺寸。
- 默认、开发、指挥中心和专注为初始布局。开发布局在右边放 Work 和待审批，在状态栏放节点和额度。专注布局在对话旁不放额外卡片。布局名称和卡片均可编辑。
- 编辑器左下选切换范围，再在顶部选布局。范围为项目时，保存后在匹配该项目的页面自动使用所选布局。「跟随全局」取消绑定。同一布局的修改对所有使用它的项目有效。若只想改一个项目的卡片，先选项目并点「复制到此项目」。
- 支持撤销和重做，最多保留 40 步。「保存布局」一次写入所有草稿，「取消」或 Esc 放弃本次修改。编辑器外快速切换和折叠即时保存。
- 布局只保存在当前客户端的 `crossagents.workbench.v1`。导出可复制当前布局 JSON，在另一台设备导入为副本。导出不含项目绑定、会话、监控数据和插件代码，自定义名称随布局保留。导入校验版本、大小、标识、尺寸、数量和引用。每台客户端最多 24 个布局，每个布局 48 张卡片。缺失的插件不会被自动安装或启用。

## 数据和边界

- Work 与侧栏复用最近 12 轮数据。标准卡片可进入轮次及任务。待审批卡片复用待办规则，展示未处理提问、审批和近期验收，点入原页面操作。超过近期范围的任务可能需要进入工作组查看。
- 额度与侧栏复用账号池和额度快照。未上报的额度不按零计算。
- [节点监控](NODE-MONITOR.md)是独立扩展。原有带侧栏摘要的版本可继续使用紧凑和完整视图。1.3.0 增加极简和标准视图。温度等硬件数据仍由实际采集器决定。
- 工作台未新增 Hub API、执行权限或移动端页面。原工具标签和卡片可同时存在。项目绑定通过工作目录匹配，重命名目录后需要重新绑定。

## 扩展接入

使用原有 [GUI 扩展机制](EXTENSIONS.md)，在 `activate` 里检测 `ca.widgets`。指定同一个页面 ID 可保留原有详情链接。不要再为该 ID 重复调用 `pages.register`。

```js
export function activate(ca) {
  const h = ca.createElement;
  const compact = () => h("span", null, "摘要");
  const full = () => h("div", null, "详情");
  if (ca.widgets?.register) {
    ca.widgets.register({
      id: "overview",
      title: "示例",
      locations: ["dashboard", "left", "right", "bottom", "statusbar"],
      defaultLocation: "left",
      views: { mini: compact, compact, standard: full, full },
    });
  } else {
    ca.pages.register({ id: "overview", label: "示例", render: full, sidebar: compact });
  }
}
```

`locations` 可省略。仅允许视图与区域兼容的组合，状态栏只使用 `mini`，左栏不使用 `full`。不设 `defaultLocation` 时，用户自行添加卡片。详情页依次选用 full、standard、compact、mini。插件停用时保留布局，重新启用同一 ID 后恢复。扩展在编辑预览和多个区域可同时挂载，应在激活时创建单一数据源，按订阅启停请求，并在卸载时清理。示例见[节点监控实现](../extensions/node-monitor/gui/index.js)。

## 本地检查

```sh
npm --prefix apps/gui run typecheck
npm --prefix apps/gui test
npm --prefix apps/gui run test:browser -- --ui
npm --prefix apps/gui run build
node --test scripts/node-monitor/panel.test.mjs
```

浏览器回归使用本地模拟数据，检查布局保存、刷新、取消以及原会话输入框和未发送草稿是否保留。
