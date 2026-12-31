# 节点监控 1.3.0

桌面 0.4.0 的「更多工具 → 插件中心」可导入本地包。已在 Hub 上放置源码的实例可以直接检查待审批版本，核对权限和文件，点击「批准并启用」。

- 支持[工作台](WORKBENCH.md)的桌面界面可将监控卡片放到左右栏、底部、状态栏或工作台。极简视图显示在线数与一台在线机器的 CPU 和内存，优先展示能读到数据的远程机器，悬停查看机器名。标准视图增加显存、磁盘、网络和功耗。完整视图提供选择节点和采样控制。1.3.0 沿用 1.2.0 的采集接口。
- 右侧工具列会提供「节点监控」标签。已关闭的标签可从工具列「+」找回。原版桌面 0.4.0 同时保留左侧「扩展页面」下的完整页面入口。
- 支持 `pages.register({ sidebar })` 的新版桌面界面还会在左侧「更多工具」下方显示实时摘要。点机器名进入对应详情，点小箭头可折叠，折叠状态保存在当前客户端。极简导航模式可从「更多工具」进入详情。
- 详情可查看最近 36 次采样，间隔可选 5、10、30 秒或暂停。间隔从上次请求完成时开始计。每个桌面窗口内的摘要和详情共用一份采样和节点选择。收起左侧摘要且关闭其他监控视图，或窗口进入后台隐藏状态后不再发新请求。已发出的单次采集可能还在完成。

## 查看详细数据

节点行显示内存与显存的已用量和总量、系统盘剩余容量、网络速度和 GPU 功耗。点选节点后，详情列出系统运行时长、进程和线程总数、逻辑核负载、磁盘读写吞吐及显卡状态。仅采集硬件指标和计数，不采集进程名称、命令行、文件名或网络地址。

- Windows 按两次 CPU 空闲时间计数的差值计算占用率，并汇总系统网络接口、物理磁盘吞吐，显示各固定盘容量与内存提交量。NVIDIA 额外查询功耗、功耗上限、核心和显存频率、风扇转速百分比及视频编解码负载。
- Linux 读取各逻辑核时间差、设备网卡和整盘字节计数差，显示交换空间。网速是接口累计值的变化，包含本地网络流量。虚拟机可能只暴露部分指标。
- 每台最多展示 128 个逻辑核。低于 1% 的非零占用显示为「<1%」。未上报的硬件指标会隐藏或标为「—」。macOS 只补充开机时长、进程数与线程数。

升级至 1.2.0 需要同时更新插件和采集器中的探针脚本。插件界面也兼容旧数据，缺少的字段不会被补成零。

## 支持范围

- 目标为 Linux Hub 0.4.14、Python 3.10+、桌面扩展 API 1。界面通过现有节点列表读取在线状态，使用插件工具需要能写入的桌面身份。插件发给 Hub 的工具令牌为 read，工具只向 human 开放。
- 仅安装插件可以看节点状态和 Linux 中心的资源。Linux 读取 /proc、根卷、可用的 hwmon 和 thermal 设备，GPU 读取 NVIDIA 或 AMD 设备暴露的指标。云虚机通常看不到物理温度。
- 对 Windows、Mac 和其他 Linux 节点的远端采样需要下述独立采集器。Windows 使用 PowerShell 和系统性能计数器。NVIDIA 使用系统目录下的 nvidia-smi，其他 GPU 尝试显示最忙引擎的利用率。CPU 温度取已运行的 LibreHardwareMonitor 或 OpenHardwareMonitor 经 WMI 提供的最高 CPU 读数。不会安装驱动。
- macOS 使用 top、vm_stat、df 和 IOAccelerator。内存按总量减空闲、非活跃及推测页估算。Apple 芯片使用共享内存。温度仅在已有 osx-cpu-temp 且返回有效值时显示。
- 缺少硬件、权限或传感器时显示「—」。离线清空曲线，连接标识变化时丢弃旧读数。工具最多等待远端结果 8 秒，超时不会复用上次请求的旧读数。页面显示最后更新时刻，暂停时保留最后一帧。

## 打包与检查

在仓库根目录执行，打包命令只写新文件。

```sh
node --test scripts/node-monitor/panel.test.mjs
python3 -B scripts/node-monitor/test_collector.py
node scripts/package-extension.mjs extensions/node-monitor node-monitor.json
```

## 可选的 Linux 中心采集器

安装需要中心所有者明确授权。插件和后台采集器独立更新。插件不接收管理凭据、不指定命令和目标。采集器在 Hub 所有者账号下使用本机管理接口，只连接 127.0.0.1:7420，读取默认目录下由 Hub 轮换的 token。它可以在允许列表内的已连接节点上执行随采集器一起部署的固定脚本，安装或更新前请检查脚本。请只允许本人信任并有权管理的节点。不要把管理凭据写入插件或配置文件。

1. 在 Linux Hub 主机上以运行 Hub 的普通用户操作。需要默认的 ~/.crossagents 和用户级 systemd。准备一个独立的 allowed.json，键为配对节点 UUID，值为 windows、macos 或 linux，最多 8 项。示例中的 UUID 请替换成实际值。

```json
{"00000000-0000-0000-0000-000000000001":"windows"}
```

2. 在仓库根目录运行下列命令。安装脚本复制已经审查的固定脚本到 ~/.local/share/crossagents-node-monitor，注册用户级文件监听。无需开放网络端口或重启 Hub。

```sh
sh scripts/node-monitor/install.sh /path/to/allowed.json
systemctl --user status crossagents-node-monitor.path
```

   对需要在无人登录时采集的服务器，使用 `loginctl show-user "$(id -un)" -p Linger` 检查用户服务能否跨登录运行。若显示 `Linger=no`，可由主机所有者运行 `loginctl enable-linger "$(id -un)"`。这项设置影响该用户的所有用户级服务。停用采集器后，只有在原来关闭且没有其他服务依赖它时才用 `loginctl disable-linger "$(id -un)"` 恢复。日常等待采样时 `.path` 应为 active，单次采集结束后 `.service` 返回 inactive 属于正常状态。

3. 打开面板点击刷新。插件通过自己的数据目录触发一次采集。每次只覆盖一份 snapshot.json，不写历史数据库，不接受来自页面的命令参数。采集器仅会对配置中 ID 和操作系统都匹配的在线节点发起请求。在系统服务不可用时，仍可查看中心和节点在线状态。
4. 停用采集器可执行以下命令。插件停用后页面本身也会停止触发采集。

```sh
systemctl --user disable --now crossagents-node-monitor.path
systemctl --user stop crossagents-node-monitor.service
rm -f "$HOME/.crossagents/extension-data/node-monitor/collector.enabled"
```
