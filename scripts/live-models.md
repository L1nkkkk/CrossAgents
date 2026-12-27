# 隔离 Hub 模型切换验收

在独立检出根目录用 PowerShell 串行执行。需要 Rust、Node.js 和 CrossAgents 执行器。忽略的父测试会定位同一 target 下的模拟 CLI，调用 `scripts/live-models.mjs`。不需要配置登录或已有源。

```powershell
$e = (Get-Command crossagents -ErrorAction SilentlyContinue).Source
if (-not $e) { $e = Join-Path $env:LOCALAPPDATA 'CrossAgents/crossagents.exe' }
$env:CARGO_TARGET_DIR = Join-Path $PWD target
& $e exec --resource "build=$env:CARGO_TARGET_DIR" -- cargo build -p crossagents-mock-agent -j 4
if ($LASTEXITCODE) { throw "mock build failed" }
& $e exec --resource "build=$env:CARGO_TARGET_DIR" -- cargo test -p crossagents-hub --lib -j 4 echo_rejects_wrong_or_missing_effort_for_the_right_model
if ($LASTEXITCODE) { throw "echo regression failed" }
& $e exec --resource "build=$env:CARGO_TARGET_DIR" -- cargo test -p crossagents-hub --lib -j 4 isolated_model_processes -- --ignored --nocapture
if ($LASTEXITCODE) { throw "live test failed" }
```

请直接执行原生命令，保留 Cargo 与测试参数之间的第二个 `--`。确认负例和父测试各有 1 项通过。父测试另启动两个测试进程，子入口需要 Node 注入的环境，单独运行该入口会直接返回。

`finish` 在同一条模拟 CLI 回显中匹配完整的 `echo(model=<真实 ID>,effort=<档位>):`。A、回退 A、离线重启和跨越切换的长轮应为 `demo-a/high`，B 的新请求应为 `demo-b/medium`。负例保留正确 ID，分别给错误档位和空档位，并检查错误 ID 配正确档位也会失败。请求日志另核对线程与轮次，首轮可以继承线程模型。

## 原联调实测记录

下表保留 #live 早期记录。加入模型与档位联合断言后的运行分支结果见[集成复跑](../docs/VENDOR-MODEL-UPDATES.md#长轮实测与重启边界)。

Windows，Hub 0.4.9。连续两次通过，父测试分别用时 1.92 秒、1.94 秒，不含编译。以下为第一次成功运行。每次运行重新生成密钥、目录和端口。

| 阶段 | 主登录列表 | 受限登录列表 | 别名新请求与实际输出 |
| --- | --- | --- | --- |
| 内置 | demo-a、demo-b | demo-a，档位 [] | 无包别名 |
| A 1.0.0 | demo-a、demo-b | demo-a，档位 [] | thread-82564-0，demo-a / high |
| B 2.0.0 | demo-b | 空，拒绝 demo-fast | thread-67160-0，demo-b / medium |
| 停源退 A | demo-a、demo-b | demo-a，档位 [] | thread-79748-0，demo-a / high |
| 离线重启 | demo-a、demo-b | demo-a，档位 [] | thread-88392-0，demo-a / high |

- A 的 demo-a 窗口 64000，支持图片，主登录档位 low、high。未覆盖的 demo-b 使用默认 low、medium、high，图片和窗口未知。B 的 demo-b 窗口 128000，禁图，档位 medium。B 删除 demo-a 和 demo-old，拒绝两项的新建请求。另对同一已验证快照以未知发现输入调用合并函数，A 新增 demo-old，B 移除，回退后恢复。Qoder CN 的插件列表和档位始终一致。
- 源监听 127.0.0.1:51292，Hub PID 53920 监听 127.0.0.1:51293。长轮 Agent 01a2b7cb-067e-7707-a646-2e10f671ba8e 唯一消息 01a2b7cb-0683-771a-947e-b00e9091b3e7 在 A 启动。检查点 0、1、2 分别在 A、B、停源回退 A 输出，相同 CLI PID 79248、thread-79248-0、turn-79248-1。仅一次会话启动、一次轮次启动，最终输出 `echo(model=demo-a,effort=high): long [checkpoints]`，原消息 EndTurn。
- 每个旁路请求均传 demo-fast。模拟端记录 thread/start 的真实 ID 和同线程 turn/start。实测首轮省略 model，继承线程设置，逐轮校验实际 echo。旧 Hub 退出后新 PID 67056 监听 127.0.0.1:59264，同一 home 离线恢复 A，无安装令牌。

## 边界与清理

本联调只安装 Codex 模型包。普通 Qoder CN 核对目录条目及插件模型和档位列表，未安装、登录或发起对话。Claude 沿用离线演练与解析测试的第二厂商夹具，未进行 Claude 实机或双厂商同时切换验收。旧客户端兼容由结构与缓存测试覆盖，未启动旧版桌面。

重启发生在原消息结束、旧 Hub 正常关闭之后。同一 home 由第二个测试进程打开。测试使用 `VendorSources::with_sources` 注入源，它绕开生产构造器的展示缓存读取，因此测试显式调用生产 `load_cache`。模型包从专用本地凭据复验，重启后核对 A、无安装令牌和新请求回显。未覆盖在途崩溃、跨重启继续同一轮、默认官方地址发现或生产二进制自启动。

两个独立 Rust 测试进程依次用真实 Hub 启动函数、HTTP API、持久化、验签、原生驱动和事件总线。测试构造器注入回环源及临时公钥，模型恢复沿用 Hub 的专用存储。源使用 pack 的 rehearseModels 原始索引、签名与 Codex 载荷。断网通过停止回环源并等待监听任务取消实现，未改系统网络。没有启动发布版桌面或生产 Hub 可执行文件。

子进程环境只传系统目录和测试变量。home、应用数据、临时目录、工作目录与 PATH 均在本次临时树内。启动前关闭 detect_accounts 和 probe_defaults，复用 runtime 的全厂商绝对路径 no-real-cli 覆盖，仅 Codex 指向临时复制的 mock。列表返回的 CLI 路径也须在临时树内。账号身份、model/list、推理输出和检查点由模拟程序提供，未验证真实厂商服务。每个事件等待上限 30 秒，子进程上限 150 秒，Node 在 finally 清理临时树。首轮成功后核对临时目录及上述 Hub、CLI PID 均已消失。
