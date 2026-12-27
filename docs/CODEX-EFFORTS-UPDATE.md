# Codex 推理档位包的更新与回退验收

`codex` 官方覆盖包只声明 `name` 和 `efforts`。Hub 验证目录索引的 Minisign 签名、`plugin.toml` 的 SHA-256 和清单字段，再切换生效版本。内置 `codex-native` 驱动继续服务已打开的线程。通过 `GET /v1/plugins` 新读到的 Codex `efforts` 是厂商档位列表。某个登录或模型由 CLI 明确提供的档位仍遵循原有优先级，正在执行的轮次也继续使用启动该轮时选定的档位。

## 与模型包并存

本页记录第三阶段。已发布的 0.4.10 也不含该审阅版，下面的版本仅供历史演练。正式最低版本应取实际首个支持相应能力的发行版。需要按模型设置档位、别名、窗口或图片时使用[官方模型包](VENDOR-MODEL-UPDATES.md)，其安装与回退请求使用 `models:codex`。裸 `codex` 只改厂商默认档位，两者分开验签恢复和记录最高版本。明确的账号限制、显式本地档位和逐模型包值优先于厂商默认，明确空数组禁止回填。

重建官方索引须保留 `vendors`、`codex_efforts` 和 `model_overlays_v1` 以及历史载荷。已有模型条目时，下面的档位演练、打包与 `--check` 命令末尾均需追加 `--first-model-hub <实际首个支持模型包的正式版本>`，该版本必须高于 0.4.10。无需真实源的流程见[离线演练](../scripts/model-overlay.md)。

## 与既有厂商源一起演练

已发布的 Hub 0.4.10 及更老版本缺少第三阶段的强制最低版本检查。不要把 Codex 放进旧索引的 `vendors` 数组。新索引使用同级字段 `codex_efforts`，只允许已验签的内置官方源将它合并到内存目录。旧客户端仍能读取已有厂商，桌面降级后也不会从普通目录缓存获得 Codex 安装项。

准备一份含有效 `index.json` 和 `index.json.sig` 的官方厂商源检出。以下命令中的 0.4.10 是示例，正式签名前请填写实际首个包含安全切换能力的 Hub 版本。工具验证已有索引，保留其他条目，向新临时目录写入索引、签名和版本专用的 `overlays/codex/<版本>/plugin.toml`。演练只用临时密钥。

```powershell
crossagents exec --resource build -- node --test scripts/codex-overlay.test.mjs
crossagents exec --resource build -- node scripts/codex-overlay.mjs --dry-run ../CrossAgents-vendors 1.0.0 0.4.10 low medium high
```

正式打包需显式将 `--dry-run` 改成 `--sign`。这只生成待审核目录，不会改动源仓库或上传。核对三个文件后在厂商源中一并发布，确保索引与签名字节使用 LF，保留已发布的旧版本目录。厂商源现有的 `build-index.mjs` 会重新生成普通厂商列表，单独运行它可能移除新字段。后续发布其他厂商时须保留该字段并对最终索引重新签名。禁止复用旧版本号。

在下面的集成测试前设置 `$env:CROSSAGENTS_TEST_VENDOR_DIR = (Resolve-Path ../CrossAgents-vendors).Path`，可使用该目录的真实签名索引作为基线。测试用临时密钥重新签署 A、B 两版，检查普通厂商列表与兼容缓存保持一致。测试结束后清除该环境变量。未设置时仍使用原有单包夹具。

以后重建厂商源后，用 `node scripts/codex-overlay.mjs --check <上次发布目录> <待发布完整目录>` 比对两份正式签名索引。若旧条目消失、同版本被篡改、载荷摘要不一致或 Codex 混入普通厂商列表，检查会失败。此检查由发布者手动执行。

## 在隔离环境复现 A → B → A

从当前工作树根目录用 PowerShell 运行。需要 Rust 工具链和 CrossAgents executor。本例使用当前工作树的 `target`，并将可检查的两版测试包保存在独立的临时目录中。

```powershell
$targetPath = Join-Path (Get-Location).Path 'target'
$executor = (Get-Command crossagents -ErrorAction SilentlyContinue).Source
if (-not $executor) { $executor = Join-Path $env:LOCALAPPDATA 'CrossAgents/crossagents.exe' }
$bundleOutput = Join-Path ([System.IO.Path]::GetTempPath()) ('crossagents-codex-bundles-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $bundleOutput | Out-Null
$env:CROSSAGENTS_LIVE_MOCK_CODEX = Join-Path $targetPath 'debug/crossagents-mock-agent.exe'
$env:CROSSAGENTS_LIVE_BUNDLE_OUTPUT = $bundleOutput

try {
    & $executor exec --resource "build=$targetPath" -- cargo build -p crossagents-mock-agent -j 4
    if ($LASTEXITCODE -ne 0) { throw "mock build failed ($LASTEXITCODE)" }
    & $executor exec --resource "build=$targetPath" -- cargo test -p crossagents-hub --lib -j 4 signed_codex_overlay_keeps_one_live_turn_through_update_and_offline_rollback -- --ignored --nocapture
    if ($LASTEXITCODE -ne 0) { throw "live acceptance failed ($LASTEXITCODE)" }
    Get-ChildItem -Recurse $bundleOutput
} finally {
    Remove-Item Env:CROSSAGENTS_LIVE_MOCK_CODEX,Env:CROSSAGENTS_LIVE_BUNDLE_OUTPUT -ErrorAction SilentlyContinue
}
```

测试单独运行，因为 Hub 单元测试构建不会生成 mock 可执行文件。测试在临时 Hub home 内创建独立的 `CODEX_HOME`，用随机端口上的 `127.0.0.1` 源和测试夹具中的固定种子签名。测试公钥仅由该测试的 Hub 构造传入。源返回的原始内容会写入 `1.0.0/` 和 `2.0.0/`，每版包含 `index.json`、`index.json.sig`、`plugin.toml`、`minisign.pub`。保留清单的 UTF-8 和 LF 行末可复现相同的载荷及签名。两版清单位于 [A](../crates/hub/src/vendor_source/tests/switch/fixtures/a.toml) 和 [B](../crates/hub/src/vendor_source/tests/switch/fixtures/b.toml)。

| 顺序 | `GET /v1/plugins` 返回的 `efforts` | 观察点 |
| --- | --- | --- |
| 内置 → 首装 A 1.0.0 → 内置 | `low, medium, high` → `low, high` → `low, medium, high` | 首次回退目标为内置 |
| 重装 A 并开启一轮 | `low, high` | `checkpoint=0` |
| 同一轮中同步并安装 B 2.0.0 | `minimal, medium, xhigh` | 查到 B 后收到 `checkpoint=1` |
| 关闭回环源后回退 A | `low, high` | 查到 A 后收到 `checkpoint=2`，随后对原消息收到 `EndTurn` |
| 会话完成后关闭并启动 Hub，源仍离线 | `low, high` | 本地状态仍为 A，安装令牌为空 |

三条 `checkpoint` 都由模拟 `codex app-server` 经原线程的输出通知发出。测试只提交一条消息，比较输出事件的 Agent ID、CLI PID、线程 ID 和轮次 ID，并核对唯一的会话启动和轮次启动事件。文件闸门只在该阶段的 API 查询断言通过后推进。测试还比较切换前后的内存驱动实例，并校验最终回复中的 `effort=high` 和原消息 ID。日志中的 Hub PID 与模拟 CLI PID 分开记录。

## 后续只换包的验收

1. 在已支持此接口的同版 Hub 和桌面上，准备两份兼容的官方签名包。用更高的 SemVer 发布新的包内容，保持 `kind: overlay`、`name: codex` 和唯一的 `plugin.toml` 载荷。索引如声明 `min_hub_version`，Hub 版本须满足它。上面的测试包和公钥仅供隔离演示。
2. 在厂商源同步 A 并安装，确认新查询的 `efforts` 与 A 的清单一致。通过 `GET /v1/events?live=true` 订阅事件，再让绑定到该 Hub 的 Codex Agent 开始可观察输出的一轮。从 `agent.session_started` 和 `agent.turn_started` 记录 Agent、线程和输入消息 ID，同时记录该会话的 CLI PID。
3. 替换源上的索引、签名和载荷，继续使用同一个 Hub。同步 B，使用新返回的安装令牌安装，再查 `efforts`。观察原轮的 `agent.output`。断开源后，使用最新的回退状态退回 A，再查询 `efforts`。核对原进程继续输出，并收到原消息的 `agent.turn_completed` 和 `end_turn`。
4. 轮次结束后可在同一 Hub home 重启验证有效版本。需要确认首装恢复内置时，用一个没有安装记录的隔离 home 独立执行 A → 内置。

## API、权限与限制

- 使用有人授权的凭据执行 `POST /v1/vendor-sources/sync`、`/install`、`/rollback`。只读凭据可查询 `GET /v1/vendor-sources` 和 `GET /v1/plugins`。同步正文为 `{"source_id":"official"}`，安装正文为 `{"source_id":"official","name":"codex","install_token":"…"}`，回退正文为 `{"source_id":"official","name":"codex","revision":"…"}`。此处的裸 `codex` 请求只适用于内置官方源的 Codex 档位覆盖包。从最新响应的 `codex_efforts` 取令牌或 revision。发生冲突时重新读取状态，安装前重新同步。
- 重启后有效版本从本地恢复，安装需在当前 Hub 进程重新同步。回退使用已保存且仍通过验证的上一个版本或内置版本，支持离线，并消耗这次回退目标。回退保留已安装过的最高版本记录。低于它的候选安装会被拒绝，同最高版本只有签名绑定的相同版本及载荷可以再次安装，已处于活动状态的版本也无需重装。
- 本地 `plugins/codex` 或 `config.toml` 中显式配置的 Codex `efforts` 会阻止官方切换。保留手改文件，按需备份并将本地目录移出插件目录，或经确认后移除本地档位覆盖，再刷新、同步并查看阻塞原因。普通源的历史安装缺少安装指纹，或者树已偏离原指纹时，更新与卸载会返回冲突。先保全原目录，再由维护者将其移出托管位置并按受信任来源重新安装。运行审批和自动信任只授权运行当前树。
- 官方活动包被手改或损坏时，Hub 在启动或刷新中复验，保留受损目录，并尝试选择可验证的上一版，否则恢复内置配置。若最高版本的签名凭据也无法验证，Hub 会阻止候选安装。
- 此验收覆盖同一 Hub 上的本地 Codex 原生驱动与纯数据包切换。它使用模拟 CLI，外部真实登录的模型能力、不同 CLI 版本和远端执行节点需在对应环境另验。
