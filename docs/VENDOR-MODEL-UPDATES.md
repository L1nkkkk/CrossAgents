# 官方厂商模型包的更新、选择与回退契约

本文供 #package、#switch、#pack、#runtime、#gui、#live 和 #verify 共用。第 1、2 节描述本次检出的实现，第 3 节起是后续实现与验收约定。示例均用虚构模型和隔离环境，不能据此认定已部署或已通过联调。

一次更新分三步。同步只刷新候选，用户安装或回退才切换已验证的模型数据，新建会话或用户明确换模型时才把选择解析为驱动接收的 ID。源、插件、账号和会话各有自己的状态，不能把一次目录刷新当成重新登录或重建驱动的理由。

## 1. 可以复查的基线

| 对象 | 提交及含义 |
| --- | --- |
| Work 起点 | `a8d6d3b38a0118ace0952fdcaa06d16d1b1acf4d`，桌面 0.3.40，Hub 0.4.9 |
| 第三阶段审阅分支 `review/codex-efforts-0340` | `9b7fe243ef256fe0bbccbad0e7299fcdea29e3d7` → `741b0810a9ef61b080396f1025ea0b05d24f3695`。#baseline 复用这两笔相对起点的净改动，41 个文件 |
| 实际运行分支 `crossagents/d3af0e14` | `aa7e2dd0ff5ebc8d7db27fc140eead2d9a806520`。与上述审阅末端的整树均为 `ef05002680b8bf3f0170368da1219f96bdfde5d1`。本任务同步后的检出头 `c6b31c03` 含旧文档草稿，代码依据为 `aa7e2dd0` |
| #baseline 核对时的本地 `main` | 另经 `30b7e15f` 到 `af3ee2434f7a43977e2e8fae2c81fdb080e831ff`，桌面 0.3.41，Hub 0.4.10。未含以上两笔，逐任务审核人等后续改动不在本次运行基线，最终集成时应保留 |

[第三阶段指南](CODEX-EFFORTS-UPDATE.md) 中的 0.4.10 只是当时的例子。即便同为 0.4.9，运行分支也比已发布版本多了第三阶段代码。版本号、桌面版本、`API_VERSION` 和 `codex_efforts` 均不能单独证明支持模型包。首次需部署含解析器、存储、运行时和 API 的 Hub，以及具备相应桥接路由的桌面。后续仅换符合本文的签名数据即可。驱动协议、可执行适配器、权限、桥接、密钥或新能力需要相应原生实现和部署，参见 [设计 §9、§11](DESIGN.md) 和 [界面更新](UI-UPDATES.md)。

## 2. 现有数据流与接入点

### 2.1 清单、信任与第三阶段

1. `crates/plugins/src/vendor.rs` 的 `VendorRegistry::build_builtin` 从 `crates/plugins/agents/*.toml` 嵌入九家描述，注册账号工厂、原生驱动、`AcpDriverFactory` 和 `DriverRpcFactory`。`crates/plugins/src/builtin.rs` 的 `all/config` 提供内置配置。`crates/plugins/src/manifest.rs` 的 `parse_in` 读取普通清单的数组或 `[models].fallback/efforts`，`load_manifest_in` 用于目录插件。
2. `crates/hub/src/lib.rs::start_with_sources` → `crates/hub/src/plugin_trust.rs` 的 `PluginTrust::initial_scan/assemble` → `PluginRegistry::from_sources`。`scan` 管理 `plugins/<name>/`、`plugins-trust.json` 和 `plugin-versions/<name>/<指纹>/`。`sync_external_accounts` 绑定获准的外部账号适配器。运行审批、自动信任与普通安装的 `.crossagents-source.json` 来源及树指纹是不同依据，不能用审批代替安装指纹。
3. `crates/plugins/src/lib.rs` 的 `build_entries` 按内置、可用目录、`config.toml` 顺序调用 `PluginConfig::overlay`，非空列表整表覆盖。目录或本地配置给了非空模型列表即置 `models_pinned`，空数组沿用原值。`PluginRegistry::reload` 复用未变驱动，`can_reuse_codex_driver` 还允许内置 Codex 仅改变档位、目录与描述来源。`CodexDriverFactory::build` 会把 `config.models` 传给驱动，因此不能把在线模型包塞入普通目录或写进该配置来实现更新。
4. `crates/hub/src/vendor_source.rs` 的 `VendorSources::sync` → `fetch_source_index/fetch_one_index` 从 `SourceConfig::official_default` 的固定地址及镜像获取 `index.json` 和 `index.json.sig`。`verify_minisign(pk, &index_bytes, sig_text)` 验证原始字节。只有内置 `official` 且有签名凭据才由 `parse_index` 把同级 `codex_efforts` 加入内存目录。`State::begin_sync/finish_sync` 管理同步代次，`CachedSource.current` 跳过序列化。`save_cache` 从官方普通缓存剔除 Codex，`load_cache` 只反序列化展示数据。`vendor-sources.json` 存源配置，`vendor-source-cache.json` 按源保存时间、错误和普通条目。
5. `prepare_install` → `current_catalog/check_entry/check_hub_version` → 暂存下载和 SHA-256 校验 → `with_current_install` 再核同步代次。普通安装走 `legacy_target`、目录交换及信任流程。第三阶段用 `official_local/official_status`、`install_token`、`check_revision` 和 `commit_official`，在插件变更锁下切换并 `reload_with_official`，`publish_switch` 发 `plugin.changed`。`crates/hub/src/vendor_source/official.rs` 的 `OfficialStore` 在 `vendor-overlays/codex.json` 记录活动、上一版、最高版本和修订，独立版本目录含 `payload/plugin.toml` 与签名凭据。`check_candidate/verify/recover_active` 负责防降级、复验和恢复。
6. 第三阶段 `kind=overlay` 的唯一载荷必须是普通文件 `plugin.toml`。`manifest::load_data_overlay_in` 和 `official::verify_payload` 只接受 `name="codex"` 与 1–16 个唯一 `validate_slug` 档位。`plugins/codex` 或本地非空 Codex `efforts` 阻止官方档位切换。`scripts/codex-overlay.mjs` 的 `signedBase/buildOverlay/checkTransition/stage` 维护 `overlays/codex/<版本>/plugin.toml`。新模型字段不能放宽这条路径。

### 2.2 发现、传输与账号

`crates/drivers/src/locate.rs` 的 `Locator::locate_in` 和 `Cli` 按显式 `native_command`、环境变量、PATH、预设路径、随附程序查找，再处理 shim。`Cli::version_in` 缓存版本探测。`crates/hub/src/refresh.rs::Refresher::start` 通过 `refresh_cli/probe_cli` 重探并通知。`api.rs::plugin_info/create_agent` 及 `collab.rs::CollabSetup::prepare` → `version_gate.rs::check` 保留 CLI 最低版本判断。CLI 未报版本不等于已知过低。此门槛与包的 `min_hub_version` 分开，模型包不能触发命令安装或改变查找规则。

| 路径 | 当前信息来源和实际传输边界 |
| --- | --- |
| `crates/core/src/driver.rs`、`crates/core/src/account.rs`、`crates/core/src/attachment.rs` | `Driver::models/model_efforts`、`DriverSession::set_model/attachment_support`、`ModelInfo` 和 `AttachmentSupport.image`。`ModelInfo` 有 `id/name/description/context_window/efforts`，还没有每模型图片字段。`crates/hub/src/runtime.rs::Runtime::attachment_support` 优先采用会话协商结果 |
| `crates/plugins/src/codex_account.rs`、`crates/plugins/src/codex_account/models.rs` | `CodexAccounts::models` → `Snapshot::resolve`，按账号 home 读 `models_cache.json`。`auth.json` 身份变化清旧值，`current` 检查 300 秒与 CLI 写入版本。允许时经代理检查调用短命 `app-server` 的 `model/list`，仅取同 ID 的缓存补全上下文、档位。失败重试间隔 60 秒，最近成功快照最多沿用 1800 秒，另有磁盘兜底。不能回写厂商缓存 |
| `crates/drivers/src/codex_native/models.rs`、`mod.rs`、`wire.rs` | `ModelCatalog::read`、`list_models/append_page` 跳过隐藏项，优先真实 `model`，缺失才取 picker `id`。`CodexNativeDriver::models` 有配置先用配置，否则看默认登录缓存。`thread_start/thread_resume` 传初始模型，`set_model` 写后续选择，`turn_start_with_skill` 按需发模型和档位。首轮可继承线程模型 |
| `crates/drivers/src/with_native/mod.rs`、`codebuddy_native/mod.rs`、`claude_native/mod.rs`、`stream_json/mod.rs` | With 的 `list_models` 调 `model list`，`models/model_efforts` 暴露发现值。CodeBuddy 有按模型缓存，Claude 经 `StreamJsonDriver`。`crates/plugins/src/claude_account.rs` 和 `codebuddy_account.rs` 的 `models_of` 解析初始化结果。不得把驱动静态列表误标成登录实测 |
| `crates/drivers/src/cursor_native/mod.rs`、`gemini_native/mod.rs`、`antigravity_native/mod.rs` | `models` 与账号发现并存。`crates/plugins/src/cursor_account.rs::fallback_models` 可直接读内置配置，`gemini_account.rs::models` 可回到静态列表。Cursor 依赖真实变体，Antigravity 的 `resolve_model_effort` 处理变体与独立档位互斥 |
| `crates/plugins/agents/qoder-cn.toml`、`crates/plugins/src/qoder_account.rs`、`crates/drivers/src/qoder_native/mod.rs` 与 `acp/mod.rs` | CN 独立账号、`region=china`、`gateway.qoder.com.cn`、`qoderclicn --acp`、内置 `auto`。默认 `acp-generic`，可选 `qoder-native`。`QoderAccounts::models`、原生 `models` 各读自己的发现结果。ACP 的 `apply_model_and_effort` 通过 `acp/wire.rs` 的 `SelectOption::resolve/split_effort_suffix` 匹配会话选项。国际版 `qoder` 单独注册 |
| `crates/plugins/src/external_account.rs`、`crates/node/src/stdio.rs` | `ExternalAccountProvider::models/invoke` 向已配置适配器请求模型。`stdio_driver` 构建外部 RPC 驱动，`StdioDriverInfo::models/model_efforts` 读 `plugin_snapshot`、固定列表或默认档位。只接收已授权适配器的发现值，模型数据无权新增或改写适配器 |

`crates/hub/src/accounts/catalog.rs` 的 `Accounts::read_models` 按登录身份和 ticket 合并并发读取，受风控和出口阻塞约束。`offered_models` 非阻塞取多登录并集，`offered_model_efforts` 取先报告的档位。`models` 显式读取并对返回项清除不可用记录，`models_for_agent` 确认实际登录，空缓存首次最多等 3 秒。当前变化检测主要比较 ID 和档位。`crates/hub/src/accounts.rs` 的 `account_for/fit` 与 `runtime.rs::learn_model_result` 还涉及隐式登录、额度与真实失败记录。合并出的静态候选不能冒充一次成功的账号发现。

### 2.3 Hub、客户端和审核

| 读取或操作 | 实际调用链与注意点 |
| --- | --- |
| 插件列表、设置与招人 | `crates/hub/src/api.rs::list_plugins/plugin_info` → `crates/hub/src/models.rs::available`。未固定时优先账号并集，否则取 `driver.models()`。CLI 过低清空 `all_models`，未安装或过低不提供 `models`。`ModelChoice::filter` 用 `models.json` 的 Allow/Hide 筛选，交集为空时退回传入的全部候选。`efforts_for` 为非 ACP 聚合登录或驱动档位。`collab.rs::HubHost::available_models_on/available_models` 另有招人加载路径，需一起接入 |
| 账号、创建和切换 | `api.rs::quota/account_models/create_agent/set_model`，`runtime.rs::Runtime::open/set_model/model_levels` → `models.rs::ModelCatalog::levels/account_levels`。当前空模型或 ACP 跳过这一档位查询。绑定登录有非空列表、未固定且 ID 不在表中时拒绝，空列表视为未知，固定列表有例外。登录存在但该项档位缺失不读另一登录。`open` 拒绝已知不支持的档位，`set_model` 目前会清掉不兼容档位，包括显式传入的值，见 §5 的新旧边界 |
| 远端 | `crates/cli/src/cmd/node.rs::collect_plugin_snapshots/push_node_snapshot` → `crates/hub/src/api_nodes.rs::node_snapshot` → `crates/hub/src/remote_nodes.rs::apply_snapshot/account_models/remote_plugins_with/snapshot_to_plugin_info`。带 epoch 和 revision 时拒绝过期更新。`crates/node/src/remote.rs` 的 `RemoteDriver::open/RemoteSession::set_model` 发 `Op::Open/SetModel`，`crates/node/src/service.rs` 在有预处理器时调用 `validate_model`。执行节点的 `NodeSpecPreparer` 再按当地登录、CLI 和出口限制校验。中心的本机缓存不能替代节点快照 |
| 连接和设置 | `apps/gui/src/api.ts` 的 `info` → `lib/features.ts::noteHub`，`vendorSources/syncVendorSources/installVendor/rollbackVendor` → `views/VendorSources.tsx::VendorSourcesSection/CodexEffortsRow/runAction`。`lib/vendorSources.ts::vendorRows/codexVendorActions` 区分普通行与托管档位。`hub.ts` 的 `pluginCatalog/usePlugins/useHubData` 和 `lib/catalogEvents.ts::catalogEvent` 监听插件及账号变化 |
| 模型选择 | `apps/gui/src/views/Home.tsx` 的 `activeChoice/modelsFor/agentFor` 用于聊天和 Work。`apps/gui/src/views/Run.tsx` 在审批计划时经 `apps/gui/src/lib/workerModels.ts` 的 `workerModelGroups/workerTarget/reasoningWorkerRequest` 构建 Worker 选择。`apps/gui/src/modelPick.tsx::ModelEffortPicks` 调 `apps/shared/modelCatalog.ts::sessionCatalog` 按节点、登录重建模型与档位。`apps/gui/src/lib/modelDisplay.ts::modelDisplay` 取名称，`lib/reasoning.ts::reasoningModels/modelReasoningOf` 区分独立档位、变体和混合模式。`views/SessionComposer.tsx` 的 `/model` 当前按插件列表取首个子串命中 |
| 两种审核 | `apps/gui/src/ReviewerPicker.tsx` → `lib/workReview.ts::reviewCatalog/reviewEntry`。默认审核由 `views/Home.tsx` 创建审核 Agent 或引用已有会话，`api.rs::create_run` 收到 `reviewer` 会话标识。`views/Run.tsx` 中的 `WorkReviewDialog.tsx` 用 `reviewSessions/reviewRequest/reviewPrompt` 创建同节点聊天或发给已有会话。后者不提交任务裁决。当前 `reviewCatalog` 换了模型列表仍沿用聚合档位，交集为空还会退回插件列表 |

## 3. 签名索引和最小载荷 v1

### 3.1 一份索引，按厂商独立切换

保留官方 `index.json` 的 `schema: 1`、`vendors`、已有 `codex_efforts` 及其他原字段。同级增加可选数组 `model_overlays_v1`，只在原始索引验签成功、来源确为内置官方源时解释。普通源即使自带公钥也不获得此能力。每个内置厂商至多一个条目，同名旧档位、普通厂商和模型包属于三个不同位置。**禁止**将新条目追加到 `vendors`、`codex_efforts`、普通安装行或它们的可序列化缓存。沿用同一份 `index.json.sig`、`OFFICIAL_VENDOR_PUBKEY`、镜像及文件摘要流程，不增加签名入口或后台自动安装。

下面是只含测试候选的最小索引 B。实际重建从上一份已验签索引合并，保留普通条目（尤其 Qoder CN）和第三阶段条目。示例中的 `0.4.9` 只用于本运行分支的隔离测试，因为它的实际 `crate::VERSION` 仍是 0.4.9。发布检查必须要求实际首个实现本契约的正式 Hub 版本，至少高于 0.4.10，未确定前不可正式发布。测试和生产用同一版本比较逻辑，不能硬编码放行。

```json
{
  "schema": 1,
  "vendors": [],
  "model_overlays_v1": [
    {
      "name": "codex", "kind": "overlay", "version": "2.0.0", "min_hub_version": "0.4.9",
      "files": [{
        "path": "models.json", "url": "overlays/models/v1/codex/2.0.0/models.json",
        "sha256": "305846651a5a610370c19b78732d7346462096d64a9709496cd0caab57e3ae17"
      }]
    },
    {
      "name": "claude", "kind": "overlay", "version": "1.0.0", "min_hub_version": "0.4.9",
      "files": [{
        "path": "models.json", "url": "overlays/models/v1/claude/1.0.0/models.json",
        "sha256": "d1d921b80fc379f3bf5fadec4fdf313b783a5b9843e60af8acd8fcd5e5c89be5"
      }]
    }
  ]
}
```

仅允许以上条目字段，均必填。`name` 精确匹配 `builtin::config`，`kind` 固定。版本和最低 Hub 版本用规范稳定 SemVer `X.Y.Z`，无前缀、前导零、预发布或构建后缀，与 `scripts/codex-overlay.mjs::stable` 对齐，每段 1–9 位十进制数，包版本必须大于 `0.0.0`。比较数值优先级，`min_hub_version` 过高时列出原因且无安装令牌。一个条目只有一个文件，`url` 必须精确等于 `overlays/models/v1/<name>/<version>/models.json`，相对本次验签索引地址解析，禁止绝对地址、重定向到外部、转义路径和查询串。`sha256` 为该文件原始字节的 64 位小写十六进制摘要。包版本只有签名条目一处定义。

### 3.2 可直接取用的文件

每个代码块各为单个 `models.json`，UTF-8 无 BOM，结尾一个 LF。A 只需将上面 Codex 条目的版本及目录改为 `1.0.0`，摘要改为 `7db7e854aca0b9e90cfa2240d0867de4504525c8729ee21e00b334e1b20fab22`，重新对最终索引签名。B 保留 A 的历史目录。

**Codex A**

```json
{"schema":1,"name":"codex","models":[{"id":"demo-a","name":"Demo A","aliases":["demo-fast"],"efforts":["low","high"],"context_window":64000,"image":true},{"id":"demo-old","efforts":[]}]}
```

**Codex B**

```json
{"schema":1,"name":"codex","models":[{"id":"demo-b","name":"Demo B","aliases":["demo-fast"],"efforts":["medium"],"context_window":128000,"image":false}],"remove":["demo-a","demo-old"]}
```

**Claude 第二厂商样例**

```json
{"schema":1,"name":"claude","models":[{"id":"demo-c","aliases":["demo-review"],"efforts":[],"image":false}],"remove":["haiku"]}
```

### 3.3 严格校验边界

| 字段 | 规则 |
| --- | --- |
| 根对象 | 只收 `schema`（整数 1）、`name`（与条目一致）、`models`（必填有序数组，最多 512 项）、`remove`（可选，最多 512 个唯一 ID）。`models: []` 没有新增或修改，可单独移除。两数组都空表示本版不提供补丁 |
| 每个模型 | 必填 `id` 即真实请求 ID。可选 `name` 为显示名，`aliases` 为至多 8 个明确的请求别名，`efforts` 为 0–16 个唯一且有序的 `crossagents_core::validate_slug` 值，`context_window` 为 1 到 9007199254740991 的整数 token 数，`image` 为布尔。禁止把字符串数字、0、空字符串、`null` 当缺省 |
| ID、别名和删除项 | 仅限制来自包的输入。`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`，按完整字符串区分大小写，拒绝重复 ID、增删交集、重名别名、别名等于任一目标或删除项、自指、链和环。别名直接隶属目标，无外部目标引用。内置或本地真实 ID 冲突见 §5。既有 CLI 的合法特殊 ID 仍用旧通路 |
| 字段安全 | 显示名 1–128 个 Unicode 字符，首尾无空白，只允许字母、数字、内部普通空格和 `._()+-`，按纯文本显示。拒绝 URL、路径、控制符、脚本、选项和模板输入。新包档位还应拒绝以 `-` 开头等非 slug 值，标识只作模型参数，绝不解释为路径、命令或环境变量。所有层级拒绝未知、重复键、错误类型和显式 `null`，包括文件描述与嵌套模型。不要先转成会吞重复键的字典再检查。保留普通索引的扩展兼容性 |
| 文件与权限 | 继承索引 2 MiB 和签名 64 KiB 上限，新载荷最多 512 KiB，读、下载、落盘和复验一致。只接受单个普通文件，拒绝链接、重解析点、越界和附带文件。只构造专用数据类型，禁止反序列化成 `PluginConfig`。命令、脚本、URL、驱动、协议、账号与凭据、登录、环境、权限、审批、网络与地区、代理、探测、安装、全局档位、价格或任意附加配置均无写入口 |

同版本载荷不可重写。模型包是**相对于内置目录的一份完整补丁**，每次从相同基础重算，不把 B 叠在 A 上。B 省略 A 的新增项或别名即撤销该增补，省略对内置项的修改即恢复基础值。要从候选排除仍由基础或发现提供的项，必须显式 `remove`。索引中暂时少了条目只撤销候选，不能远程撤销已安装版。

## 4. 统一合并接口与字段优先级

#package 提供以下纯函数语义，具体 Rust 名称可随模块调整。#switch 只发布验证后的不可变快照，#runtime 给同一套函数提供真实账号和驱动输入。#pack 的正反例与 Rust 共用原始字节和预期。

- `parse_model_overlay(entry, bytes) -> Result<VerifiedData>` 验证条目绑定、大小、摘要、结构及静态冲突。调用者先验签并检查版本。输出仅为受限模型数据，不能独立证明官方身份。
- `merge_models(snapshot, scope, inputs) -> EffectiveCatalog`。`scope` 至少包含执行节点、插件、实际登录身份和驱动。`inputs` 区分显式本地列表、内置兜底、登录/CLI 的真实发现、驱动约束和可见性。输出有序真实 ID、每项有效值与来源、可用别名、移除或阻塞原因。发现状态至少区分未知、已知集合（可为空）、静态兜底，不能只传一个无来源的数组。
- `resolve_model(catalog, requested, effort) -> Result<ResolvedChoice>`。结果含真实 ID、档位、有效能力及目录代次。列表、招人、审核、新建、显式换模和提交前校验同源，不能在驱动和 GUI 各做一次不同的映射。

| 字段 | 从何取值及冲突规则 |
| --- | --- |
| 模型集合 | 先按内置顺序更新同 ID，包新增项按声明顺序附后。显式非空本地列表按 `config.toml` 高于目录的顺序整体固定，保留顺序与原 ID，包不能增删、改名或重定向固定选择。无固定列表时，实际登录的权威集合优先于静态兜底，缺登录目录才用同作用域的 CLI 发现，再缺才用补丁后的兜底。权威集合保留其原顺序和包未提到的 ID。对非固定选择最后扣除 `remove`。不可把包写成 `pinned` |
| 账号和驱动限制 | 有权威限制的登录只能使用它允许的目标，驱动明确拒绝、CLI 过低、账号不可用、风控、出口阻塞、已知模型不可用均不能由包解除。多项适用限制取交集。固定项仍保留可见，包不赋予额外资格。旧固定列表允许未被发现的自定义 ID，不能仅凭未枚举推翻本地设定，也不能绕过明确拒绝。无关登录、默认 home 与聚合并集没有授权作用 |
| 空集、未知 | 旧 `Vec<ModelInfo>` 为空、超时、未登录、尚未探测都不足以证明禁止全部。没有可靠来源时按未知处理，允许展示受限的兜底，不宣称账号已支持。可靠发现明确返回已知空集、移除后为空或账号交集为空时保持空集，禁止再退到全局列表。已知限制在同一登录刷新期间保留，不因超时拓宽 |
| 显示名称 | 同登录同 ID 的真实非空名称优先，其次包的 `name`、内置展示名或客户端 `prettyModel(id)`。固定列表不改写原有本地名称。重名显示真实 ID。保留原描述，名称和图标不参与请求匹配 |
| 推理档位 | 先看同登录该 ID 的明确 `efforts`，以及确实适用于该登录的 CLI、协议硬限制。两者都有时按账号顺序取交集。缺失时依次用显式本地档位、包中该模型档位、现行厂商默认（含第三阶段 Codex 或内置）。若存在本地非空档位限制，最终结果再按该限制收窄，交集为空则明确无档位。已知硬限制不能被默认覆盖。绑定账号未报告时绝不借用默认登录的 `driver.model_efforts` 或聚合值。只有明确适用的驱动信息才算限制。厂商默认是后备，并非该登录实测值 |
| 档位的空值 | 账号/API 缺省或旧 `null` 代表无报告，包中用省略表示无报告。明确 `[]` 保留到 API，抑制所有后备，无档位参数。非空数组只许其中的值。无证据且无默认时保持未知，不展示可用档位。独立档位、变体与混合模式仍遵守驱动，包不能生成一个变体 ID 或把变体再配冲突参数 |
| 上下文窗口 | 同账号同 ID 的有效正整数优先，缺失依次取适用的 CLI/驱动值、包值、内置值，都无则未知。已知硬上限取较小值。不得用包改写当前轮真实 token 用量、会话报告的窗口或价格 |
| 图片 | `false` 是明确不支持，缺失是未知。模型值依次取登录、适用 CLI、包、内置。驱动或会话明确不支持一律禁止。只有模型肯定支持且传输路径支持时才显示该模型可用，未知保持未知。`image=true` 无权开启附件通道、放宽格式大小限制或改变文件权限。无新数据时保留旧附件协议 |
| 设置筛选 | `all_models` 为合并后、设置过滤前的候选，`models` 再过安装状态与 `ModelChoice`。保留旧 Allow/Hide 及其失配兜底，但最多回到当前合法集合。用户隐藏不等于账号拒绝。不得写回清理用户偏好，不能借别名绕过选择器过滤 |

例如 A 对 `demo-a` 给出 `low/high`。登录甲报告 `efforts: []`、窗口 32000、图片为假，结果为无档位、32000、不可传图。登录乙只报告此 ID，且没有其他限制，结果用 A 的档位和 64000，图片仍需传输支持。登录丙的权威列表只有 `demo-old`，不能用 `demo-fast`。B 中甲即使还上报 `demo-a`，未固定时也只见移除提示。回退 A 后按当时的账号证据重算，不回滚登录。

## 5. 真实别名、保存和在途边界

1. 别名是同一插件内从**显式请求值**到单个真实 ID 的一次精确映射。先确定节点、插件、驱动、账号。包不得覆盖本地或内置真实 ID，静态冲突拒包。以后登录或 CLI 出现同名真实 ID 时禁用冲突别名并提示，保留真实 ID。不得跨 `qoder` 与 `qoder-cn`，不得用前缀、子串、显示名、计费名、大小写折叠或历史下线名猜测。`None`、空串、协议保留的默认值（如 `auto`）不得作为别名。
2. 新请求传 `model=demo-fast` 时，A 解析为 `demo-a`，B 解析为 `demo-b`。目标必须通过同一个有效目录的账号、驱动、移除和档位校验。绑定别名无法解析时明确拒绝。未经目录声明的任意输入不能当成别名，已知列表外、已移除或不可用项不自动换成默认。无模型包的旧路径保留原有直接 ID 和默认模型约定。未知能力不因映射成功而升级。
3. 在 `api.rs::create_agent`、`collab.rs::HubHost::spawn_agent/set_model` 和 `Runtime::open/set_model` 对齐解析，先得到真实 ID，再做目标账号适配、持久化、运行参数和失败记录。实际传给 `SessionSpec.agent.model`、`DriverSession::set_model`、已授权 RPC/外部适配器的值必须是该 ID，不能只改显示。ACP 对包映射的目标须命中会话提供的真实选项，不能靠 `resolve` 的模糊匹配或宽松警告退到默认。保持原生变体、ACP 档位和 Codex 清除覆盖的协议语义。
4. 新选择保存真实 ID 和作用域。已存的模型、默认审核人、模板、历史 Agent 和既有线程**不得重新按新别名解释**。旧记忆只有别名、目标变了、模型被移除、权限变化或档位失效时显示原值和原因，要求重选，禁止自动选第一项、自动清档或改投另一登录。显式新选择不支持的档位要在写入前拒绝。保留用户主动清空 `effort=""` 和无模型包时旧客户端换模的既有行为，持久化失败仍回滚活会话设置。
5. 请求进入时取得同一代快照，已接受的操作沿用解析好的目标，不得把 A 的模型和 B 的能力拼在一起。切换本身不发 `set_model`、不重启或替换驱动、不重开会话或线程、不修改已排队消息和在途轮次。继续使用既有会话时保留原绑定。真正要新开或显式换模时重验，失效就说明原因。恢复或接管不能把已运行进程当新选择。远端仅依据该节点报告，尚无匹配能力时沿用旧节点协议，不从中心向远端注入本机别名或权限。

## 6. 兼容接口与状态机

### 6.1 沿用现有 HTTP 路由

`crates/api-types/src/lib.rs` 保持 `API_VERSION = "v2"` 和 `/v1/` 路径。新增响应字段均可选，有默认反序列化语义，缺失按旧接口工作，不修改旧枚举的判别值。`crates/hub/src/access.rs`、`api.rs` 的 `require_person_grant` 和 `apps/gui/shared/hub-routes.json` 的 read/write/admin 分界保持原样。读取状态不授予操作权，不能从页面指定 URL、命令、公钥、目录或本地文件。

| 已有接口 | 扩展约定 |
| --- | --- |
| `GET /v1/info` | `FEATURES` 增加 `vendor_models_v1`。仅在全链路可用时公告。`apps/gui/src/lib/features.ts` 只信显式列表，不写入 `WITHOUT_LIST`。设置页还要检查下列状态字段 |
| `GET /v1/vendor-sources` 及原操作响应 | `VendorSourcesResponse.model_overlays_v1?: ModelOverlayStatus[]`。每项 `{name, source_id, status, changes?, refresh}`，`name` 为插件名，`source_id="official"`。`status` 复用 `VendorSwitchStatus` 的 `current/candidate_version/rollback_target/blocked_reason/rollback_blocked_reason/revision/install_token`。`current` 取实际已验证的版本，无包时为 `built_in`，有本地覆盖时另说明遮蔽范围。保留 `codex_efforts`、`entries`、`installed` 和原 `operation`。模型状态独立列出，有本地活动版但源离线时仍可见 |
| 差异和刷新 | `changes` 为 `{from, to, added, removed, changed}`，前两项用 `VendorRelease`，其余为真实 ID 数组。比较同一基础下包声明的模型、字段和别名变化，别名迁移涉及旧、新目标，去重排序。标明是包数据差异，账号最终可用性另算。只知道索引摘要时省略并提示尚未校验载荷，成功后显示上次切换的实际差异。`refresh` 取 `pending/ready/failed`，区分本地发布和账号重读，失败保留原因 |
| `POST /v1/vendor-sources/sync` | `{"source_id":"official"}`。按现行方式同步，令牌只能来自当前进程本次成功同步，不能自动切换。同步失败撤销旧令牌，不使正在使用的模型失效 |
| `POST /v1/vendor-sources/install` | `{"source_id":"official","name":"models:codex","install_token":"…"}`。`models:<插件名>` 只作请求选择器，在普通 `prepare_install` 前精确分派，后半段仍需合法内置 slug。冒号使旧 Hub 的 `validate_slug` 拒绝该请求。不得把选择器用作路径或传给普通安装。裸 `codex` 仍是第三阶段，裸 `qoder-cn` 仍按原规则 |
| `POST /v1/vendor-sources/rollback` | `{"source_id":"official","name":"models:codex","revision":"…"}`。只回退当前状态记录的目标，无网络依赖，不接受任意版本。若支持显式恢复内置，沿用 `/uninstall` 的 `name` 与 `revision`，仅撤销模型层，不能落入普通目录删除逻辑。冲突返回 409，重读状态，必要时重新同步，不自动重试写入 |
| `GET /v1/plugins` | 保持 `PluginInfo.models/all_models/shown/models_pinned/efforts/efforts_by_model`。增加 `model_revision?: string` 和 `model_details?: ModelInfo[]`，按真实 ID 展示，`ModelInfo` 新增 `image?: boolean`、`aliases?: string[]`。只公开对该作用域有效的映射。聚合层冲突的能力留未知，不能把甲的能力给乙。`PluginInfo.efforts` 继续表示厂商档位，不改为模型档位并集 |
| `GET /v1/quota`、`GET /v1/accounts/{id}/models` | `AccountQuota.models` 与后者的 `ModelInfo[]` 返回同登录有效数据，保留 `efforts: []` 和 `image: false`。`AccountQuota` 增加 `model_revision?: string`、`models_known?: boolean` 区分已知空集和暂无证据。桌面通过现有 `quota` 获取，不增加桥接白名单。`model_revision` 标识同一插件发布代次，刷新、回退到同版也可识别过期响应 |
| `POST /v1/agents`、`POST /v1/agents/{key}/model` 与运行创建 | 沿用 `model`、已有账号和档位参数。直接 API 传明确别名须能发出实际目标。GUI 选择后展示并提交已确认的真实 ID，禁止异步换目标。新建审核走同一校验。已有审核会话传 ID，保留原会话。不可用时返回可读原因和重选提示，不能写入半成品 |

### 6.2 隔离、提交、恢复

| 场景 | 必须满足的结果 |
| --- | --- |
| 降级同步与缓存回读 | 已发布旧 Hub 只识别 `vendors`，第三阶段只另识别 `codex_efforts`。新模型候选挂在已验签的独立内存对象，不能塞入 `VendorIndex.vendors`。守住 `save_cache` 和 `load_cache` 两端，普通缓存只含旧版可安全安装的普通条目。读时剔除错放的托管项、专用路径或载荷及官方 Codex，保留普通 `qoder-cn/plugin.toml`。修复污染缓存后再写回，解析旧缓存永不授予令牌。不能保证旧二进制防御人为篡改的缓存，必须从生产者保证旧版从未收到新包 |
| 持久化 | 在 Hub home 用 `vendor-model-overlays/v1/<name>/state.json` 与 `<uuid>/payload/models.json`、`<uuid>/.crossagents-source.json`，凭据保留原始索引和签名。分开保存活动、上一版、最高版本凭据和随机 revision。**不能放在 `vendor-overlays/` 内**，第三阶段 `OfficialStore::read` 看到非空根无 `codex.json` 会尝试读取并报错。也不进 `plugins/`、`plugin-versions/`、普通标记扫描、账号数据库、CLI 缓存、`models.json` 或桌面 UI 缓存 |
| 同步与冲突 | 沿用 `begin_sync/finish_sync/current_catalog`。较旧同步晚到不得覆盖较新失败。令牌绑定来源、包类型、厂商、同步代次、条目和本地 revision。重启、源改变、更新同步或同槽切换使旧令牌失效。跨厂商、档位和模型令牌不可互用。未知未来格式不安装，坏签名拒绝整个索引，坏模型扩展不能变成普通安装 |
| 安装 | 先验官方身份、版本、文件声明、令牌、最高版本和本地限制，再在发现目录外同卷暂存。校验摘要、严格解析、预建快照。复用已有锁顺序，下载不占变更锁，提交时复验同步代次、revision、当前版本、候选凭据和本地覆盖。原子替换状态文件后在同一临界区发布快照，再发变更事件。任何提交前失败均不改原指针、内存、历史、登录或信任，不发布假成功。重启以已提交指针为准 |
| 回退与防重放 | 首装 A 的上版为内置，装 B 的上版为 A。回退前验目标凭据、最低版本与载荷，成功消耗该目标并换 revision，不能用旧 revision 连退。最高已安装版本仍是 B，低于 B 或等版不同摘要一律拒绝。已活动同版不重装。回退后仅新同步的同 B 同内容可再次显式安装，或装更高版本。与第三阶段分别记账 |
| 离线启动与损坏 | 启动、刷新和回退从本地原始凭据重新验签，按专用索引分区、名称、版本、路径、摘要和 schema 复核，不信任缓存布尔值。离线恢复活动版，令牌为空。活动损坏保留现场并尝试已验证上一版，否则回内置，显示原因。无法证明最高水位、状态损坏或历史自相矛盾时阻止新安装，不能重置水位或扫描任意目录选最高。显式回退目标损坏则拒绝并保留当前正常版本 |
| 缓存与通知 | 同步重读状态，成功安装或回退换模型快照。相关读取失效并重算，保留仍适用的登录限制。`read_models` 的 ticket 和身份检查需涵盖模型代次，迟到的旧请求不能写回或清除真实不可用记录。检测名称、窗口、图片、别名和档位变化，用已有 `plugin.changed` 和账号事件通知。后台重读失败标为失败，不撤销已完成的本地安装，不能借刷新触发登录、绕过出口检查或强制启动会话 |

### 6.3 GUI 一致性

`#gui` 仅改 `apps/gui/`。可在 `src/lib/` 增加统一的账号视图函数，包裹现有 `apps/shared/modelCatalog.ts`，不要求修改共享目录。以连接、节点、插件、账号、`model_revision` 和请求序号判断响应是否仍有效。同步、安装、回退后以及 SSE 重连时重读源、插件和 quota，旧响应不得覆盖新结果。重读未完成时展示刷新状态，避免混用两个代次提交。旧 Hub 缺字段则沿用原逻辑，不能以 0.4.10 推断支持，缺失新能力不隐藏原有厂商或档位操作。

聊天、Work 主导及默认 Worker、会话换模、`/model`、默认审核人与审核改动统一按节点和登录选模型与档位。`SessionComposer` 传 `agent.node`，避免默认查本机。明确空集时不能经 `ids?.length` 退回并集。按字段是否存在区分未知与空值。登录、节点或目录变化后重验整个选择。已保存项失效保留原文，标出失效原因，禁用依赖它的新提交直至手动重选。正在运行的会话仍显示原有值。搜索可按名称发现模型，模糊命中不得作为真实映射执行。

## 7. 交付与可复查的验收

| 任务 | 直接验证的断言 |
| --- | --- |
| #package | 同一个解析器、合并器和解析请求函数跑 §3 三个样例，覆盖省略、删除、空集合、重复键、未知字段、越权、非法 ID、别名冲突、自环、跨厂商、超限、错误类型和 `null`。复跑 `manifest.rs` 的 `a_data_overlay_*`，证明模型字段进旧包仍失败，第三阶段空档位列表仍失败 |
| #switch | 扩展 `crates/hub/src/vendor_source/tests/preflight.rs` 与 `tests/switch.rs`。覆盖非官方伪装、签名/摘要错误、版本不合法或过高、重放、同版变更、错槽令牌、并发同步、指针失败、损坏恢复。用新 Hub 写缓存，再用旧版结构解析原始索引和磁盘缓存并模拟重启、安装查找。另测脏缓存读入。仅安装模型且从未装档位时，第三阶段也应看到正常内置状态。保留普通厂商及审批指纹 |
| #pack | 扩展 `scripts/codex-overlay.mjs` 所用的签名、打包与过渡检查。临时目录、临时密钥构造含普通 Qoder CN 与旧档位的基线，输出 A/B 的索引、签名、载荷及测试公钥。固定输入和时间可重现载荷与摘要。对照 Rust 解析夹具，拒绝丢旧字段、降版本、同版改内容、偷换路径、缺文件、越权字段和错误门槛。只做离线演练 |
| #runtime | §4 的甲乙丙与本地固定、模拟 CLI 发现、ACP、RPC 适配器、远端同名账号、延迟发现、默认模型和不存在的登录。列表、quota、创建、换模及审核选择一致，检查模拟驱动收到真实目标。无新包时复跑原有账号、`set_model`、插件适配器与 API 测试 |
| #gui | 两个审核入口、聊天、Work 和会话共用甲乙丙样例。模拟快速换账号、晚到响应、只变能力、移除记忆项、403、409、断网回退及旧 Hub 无字段。检查按钮、阻塞原因、版本、差异和目标，断言未悄悄提交替代项 |
| #live | 参照 `crates/hub/src/vendor_source/tests/switch/live.rs::signed_codex_overlay_keeps_one_live_turn_through_update_and_offline_rollback` 和 `crates/mock-agent/src/app_server.rs`。用真实隔离 Hub、随机回环端口临时签名源、独立 home 与模拟 CLI。内置 → A → B → 停源退 A → 结束长轮 → 离线重启。各步查源状态、插件、两账号及普通厂商。另开新请求传 `demo-fast`，捕获 `thread/start` 和实际 `turn/start` 或换模参数，确认 A/B/A 为 `demo-a/demo-b/demo-a`，检查窗口、图片、档位、移除和重启无令牌 |
| #verify | 记录实际提交、命令、结果、未覆盖范围、首次部署、后续数据更新和回退步骤。复核后续 main 改动及桥接兼容，分清模拟 CLI 与真实厂商验证。交付留在 Work 审核分支，不改生产版本或执行发布 |

联调为主登录报告 `demo-a` 和 `demo-b` 两个真实 ID 且不报档位，另一登录只报 `demo-a` 且档位为 `[]`。由此验证 B 的移除和别名不能扩大第二个登录的范围。另用未知目录验证静态新增。长轮验收仅发一条消息，A 时启动，B 和离线回退后分别放行下一检查点。按原消息和 Agent 过滤事件，分别记录 Hub PID、CLI PID、线程 ID、轮次 ID、连续输出、唯一启动及最终 `EndTurn`，排除旁路新请求干扰。长轮结束后再重启，所有等待设超时并清理临时进程和目录。不得用重开线程、仅查菜单或切换后另起长轮替代。

按 `AGENTS.md` 分层执行，所有构建与测试经 `crossagents exec --resource build -- <命令>` 或已接入执行器的 Cargo shim。若未声明 `build` 资源，按第三阶段指南指定本检出的 `--resource "build=$targetPath"`。Windows 上 Cargo 串行且每次 `-j 4`。改动 TS 导出时必须跑 `cargo test -p crossagents-api-types -j 4` 生成绑定并验证 GUI。按影响范围选择以下命令，以下均为执行器后的参数。

```text
cargo test -p crossagents-plugins --lib -j 4
cargo test -p crossagents-hub --lib -j 4
cargo test -p crossagents-hub --test api -j 4
cargo test -p crossagents-hub --test plugin_adapters -j 4
node --test scripts/codex-overlay.test.mjs
npm --prefix apps/gui run typecheck
npm --prefix apps/gui test
npm --prefix apps/gui run build
cargo test --workspace --lib -j 4
```

联调另显式执行新增的隔离长轮测试，最终补直接相关的 1–2 个模拟集成目标。全量门禁留给 Hub。全部演练只用隔离目录和临时密钥，不接触真实源、登录、桌面或在用 Hub。
