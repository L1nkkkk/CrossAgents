# 桌面界面独立更新

## 用户操作

首次使用需要先安装带有界面更新能力、已配置正式更新公钥的桌面版。打开「设置 → 关于 → 界面更新」后，点击「检查界面更新」，再下载并确认刷新。界面包按桌面版本分组，内置界面的编号为 0。界面更新不会安装新的桌面程序，也不会向 Hub 发送停止、升级或合并请求。

- 应用前先保存表单、附件和终端里的工作。刷新会关闭内嵌浏览器页面。聊天草稿沿用已有的本地存储和容量限制。发送中或待重试的消息会阻止界面刷新。
- 仅检查或下载不会切换当前界面。下载后如果退出应用，下次打开需要重新检查和下载。
- 点击「回退」并确认刷新可离线使用上一个可用版本，再次回退可恢复内置界面。回退后允许手动重新安装此前已验证的同一包。
- 若新界面没有启动，等待 30 秒。原生侧会退回上一版，上一版也失败时恢复内置界面。若启动确认前进程退出，下次启动会先回退。该检查只确认应用已挂载，无法发现所有运行中的功能错误。
- 无法进入设置时，从托盘彻底退出后加 `--safe-mode` 启动。这次启动跳过界面包和扩展。若要持续使用内置界面，可在退出后将应用本地数据目录下的 `ui/<桌面版本>` 改名留存。只处理该版本的界面缓存，保留 Hub 数据。

## 选择发布方式

| 改动 | 方式 |
| --- | --- |
| 首次启用官方模型包 | 发布带模型解析、恢复、运行时和 API 的 Hub，并部署含回退路由与对应界面的桌面版 |
| 已支持的内置厂商仅改模型目录、别名或逐模型能力声明 | [官方源模型包](VENDOR-MODEL-UPDATES.md#8-部署与日常操作)，无需构建界面包 |
| 只改 Codex 厂商默认档位 | [独立档位包](CODEX-EFFORTS-UPDATE.md)，保留同索引模型条目 |
| 使用现有 API 的 React 组件、样式和交互 | `--ui-only` |
| 新的 Tauri 命令、权限、资源协议、桌面桥或 CSP | 先发布含新壳的桌面版 |
| 依赖新增 Hub API | 先更新 Hub，并为旧 Hub 提供能力检测或降级 |
| 完整桌面或 Hub 更新 | 保留原有 `--gui-only`、`--hub-only` 和默认流程 |

界面包要求桌面版本和桥接协议完全匹配。它没有独立的 Hub 最低版本判定。发布人应确认页面在支持的 Hub 版本和离线状态下可用。桌面版本升级后从新壳的内置界面开始，旧缓存不会跨版本加载。

首次上线前核对 `apps/gui/shared/hub-routes.json` 对 `POST /v1/vendor-sources/rollback` 的 admin 权限。第三阶段已有这条路由，模型包复用它。只发界面包无法扩展旧壳权限。新界面还要核对 Hub 的 `vendor_models_v1` 和源状态的 `model_overlays_v1`。界面回退只更换前端资源，模型回退在「设置 → 智能体 → 厂商源与热修补」单独执行。两者都不会撤销已运行会话的选择。

## 构建与发布

先按仓库要求安装前端依赖。本地演练允许工作区存在修改，通过构建执行器运行。

```powershell
crossagents exec --resource build -- node scripts/release.mjs --ui-only 1 --dry-run
```

演练运行类型检查、GUI 测试、发布脚本测试和 Tauri 模式的 Vite 构建。输出的临时目录包含 `dist`、`ui.json`、`ui-1.caui` 和测试公钥。签名使用一次性测试密钥，不读取正式签名文件，不访问 GitHub。正式桌面不会接受此包。

正式发布前，将功能改动单独提交到 main，保持工作区干净。需要已有对应桌面标签、GitHub CLI 发布权限，以及与桌面版相符的 Minisign 签名密钥。目标桌面版首次发布界面包时使用 1，以后使用更大的整数。示例命令会实际上传。

```powershell
crossagents exec --resource build -- node scripts/release.mjs --ui-only 2
```

脚本核对当前提交与桌面发布标签的壳、桥接和构建配置差异。包发布到 `L1nkkkk/CrossAgents-releases` 的 `ui-v<桌面版本>` 预发布通道，先上传独立编号的资源包，再替换签名清单，最后下载核对。不会改动稳定版 latest、递增 Cargo 版本、运行 Rust 编译、提交或推送主仓库。主仓库代码按原流程单独同步。不要并发向同一通道发布。若上传资源包后更新清单失败，客户端保留原有本地界面，修复发布问题后以更高编号重发。

## 校验与恢复

原生侧只从固定 HTTPS 通道获取资源，用桌面壳自带的更新公钥验证清单。清单包括应用标识、协议版本、桌面版本、界面编号、压缩大小和 SHA-256 摘要。资源包为 gzip 压缩的 JSON 路径和 Base64 数据列表。压缩上限 24 MiB，解压后上限 64 MiB，最多 4096 个文件。只接受 `index.html` 和 `assets/` 路径。文件不按包内路径解压到磁盘。

切换前重新验签并校验内容，使用原子替换的版本记录和内存资源快照。Tauri 保持本地 App 源及主 WebView 的 IPC 限制。界面确认前版本记录保留启动标记。正常确认后只保留当前包和上一可用包。页面无法指定下载地址、缓存路径或公钥。

## 回归验证

- `node --test scripts/release-ui.test.mjs` 使用模拟发布端验证编号、临时签名、上传顺序和稳定通道隔离。
- `cargo test --manifest-path apps/gui/src-tauri/Cargo.toml -j 4` 覆盖发布与验签互操作、包损坏、崩溃、版本拒绝和离线回退。测试需要 Node.js。
- Windows 实机测试先用不同编号演练两次，将两个产物的 `dist` 目录分别设为 `CROSSAGENTS_TEST_UI_A` 和 `CROSSAGENTS_TEST_UI_B`。运行 `cargo test --manifest-path apps/gui/src-tauri/Cargo.toml -j 4 real_webview_switch_and_recover -- --ignored --nocapture`。测试在独立 WebView2 配置目录中用同一临时密钥重新打包两版资源，通过实际 React 启动确认验证切换和手动回退，再加载不报告就绪的第三版验证自动恢复。测试计时为 8 秒，不使用真实 Hub 或正式发布源。

## 同时需要更新中心 Hub 时

界面包不会更换 Hub。涉及远程文件读取等 Hub 行为时，单独发布 Hub，保留原桌面更新清单。在 Windows 上以发布 Hub 0.4.15 为例，先将已审阅的代码提交到 main，在干净的工作区执行以下命令。

```powershell
git push origin HEAD:refs/heads/build/hub-v0.4.15
gh run list --workflow hub-linux.yml --branch build/hub-v0.4.15
node scripts/release.mjs --hub-only 0.4.15 --dry-run
```

确认该提交对应的 Linux x86_64 和 ARM64 构建都成功后，在同一个 PowerShell 窗口中指定该次构建的数字 ID。演练只检查本地发布计划，正式发布时才会下载和验证 Linux 产物。

```powershell
$env:CROSSAGENTS_HUB_LINUX_RUN = Read-Host 'Actions run ID'
try {
  node scripts/release.mjs --hub-only 0.4.15
} finally {
  Remove-Item Env:CROSSAGENTS_HUB_LINUX_RUN
}
```

脚本会检查构建来源、Rust 源码、锁文件、Hub 版本文件和二进制架构，将三个平台写入同一份签名清单，核对草稿资产摘要后再公开。省略环境变量时，单发 Hub 只会提供 Windows 版。需要覆盖 Linux 节点时务必指定构建 ID。
