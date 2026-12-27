# 模型包离线演练

在独立检出根目录运行。只需 Node.js 和 CrossAgents 执行器。命令读取仓库内的 Rust 夹具及内置厂商声明，在系统临时目录生成离线源。无需设置签名、登录、厂商源或 Hub 环境变量。

```powershell
$executor = (Get-Command crossagents -ErrorAction SilentlyContinue).Source
if (-not $executor) { $executor = Join-Path $env:LOCALAPPDATA 'CrossAgents/crossagents.exe' }
$targetPath = Join-Path (Get-Location).Path 'target'
& $executor exec --resource "build=$targetPath" -- node --test scripts/codex-overlay.test.mjs scripts/release-ui.test.mjs scripts/linux-release.test.mjs
if ($LASTEXITCODE -ne 0) { throw "tests failed" }
$root = & $executor exec --resource "build=$targetPath" -- node scripts/codex-overlay.mjs --rehearse-models
if ($LASTEXITCODE -ne 0) { throw "rehearsal failed" }
$root
& $executor exec --resource "build=$targetPath" -- node scripts/codex-overlay.mjs --check-rehearsal $root
if ($LASTEXITCODE -ne 0) { throw "verification failed" }
```

每次生成新的临时密钥对，仅写出两行 Minisign 公钥 `test.pub`。索引时间固定，相同输入会得到相同的索引和载荷字节，公钥与签名随演练改变。`--check-rehearsal` 信任此目录自带的公钥，只用于检查本次演练。联调时仅向隔离测试构造器传入该公钥，每次选择下表中的一个子目录作为完整模拟源的根。不要把公钥装入正常客户端。检查完毕后可删除本次生成的临时目录。

| 子目录 | `index.json` 与 `index.json.sig` 覆盖的内容 |
| --- | --- |
| `base` | `vendors` 中唯一的 Qoder CN 条目指向 `vendors/qoder-cn/plugin.toml`。同级 `codex_efforts` 指向 `overlays/codex/1.0.0/plugin.toml`，档位为 low、high |
| `A` | 保留基线，增加同级 `model_overlays_v1`。Codex 1.0.0 的 `demo-fast` 指向 `demo-a`，Claude 1.0.0 的 `demo-review` 指向 `demo-c` |
| `B` | 只更新 Codex 模型包至 2.0.0，`demo-fast` 指向 `demo-b`，移除 `demo-a` 与 `demo-old`。保留 A 的历史文件和 Claude 条目 |

模型载荷路径为 `overlays/models/v1/<厂商>/<版本>/models.json`。三个文件均取自 [Rust 夹具](../crates/plugins/src/model_overlay/fixtures/)，字节包含末尾 LF。测试对 [非法载荷](../crates/plugins/src/model_overlay/fixtures/invalid.jsonl) 逐条计算匹配摘要并用一次性密钥签署索引，确认重复键、越权字段、别名冲突、空值和类型错误仍会失败。其他反例包括更改可信注释、删改历史文件、附加文件、链接、错放普通目录、降版和复用版本。脚本只模拟旧结构可见字段，实际 Hub 的磁盘缓存、安装、回退和重启由切换测试覆盖。

## 发布前的只读检查

沿用 `--check <上次目录> <待检查完整目录>`。它始终使用内置正式公钥，拒绝以上测试签名。若索引包含模型候选，必须在末尾提供 `--first-model-hub <首个支持此契约的正式版本>`，版本必须高于 0.4.10，各模型包的最低版本不得低于该值。正式版本未确定时保持阻塞。旧档位脚本在保留模型候选时同样需要该参数。演练使用的 0.4.9 仅与本分支 Rust 夹具配套。检查过程不会联网、签名或发布。

详见[模型包契约](../docs/VENDOR-MODEL-UPDATES.md)和[旧档位验收](../docs/CODEX-EFFORTS-UPDATE.md)。
