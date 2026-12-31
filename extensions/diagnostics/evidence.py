"""No shell, raw exception, conversation, CLI path or hostname in reports."""
import hashlib
import http.client
import json
import math
import os
import re
import shutil
import time
import urllib.parse
from pathlib import Path

RULES = [
    ("conflict", "工作区保护", "检测到未提交的重叠改动", r"has uncommitted changes[\s\S]*landing refused", "保留改动和任务分支，先核对重叠文件。"),
    ("missing", "执行环境", "找不到 CLI", r"CLI is not installed|cannot start [^\n]+: (program not found|.*cannot find the file|.*no such file)", "在实际运行节点用同一账号检查 PATH 和 CLI 安装。"),
    ("disk", "执行环境", "磁盘空间不足", r"\bENOSPC\b|no space left on device|磁盘空间不足", "检查工作目录与临时目录所在卷的剩余空间。"),
    ("memory", "执行环境", "内存分配失败", r"\bENOMEM\b|out of memory|memory allocation .* failed", "对照物理内存与提交量，检查进程资源上限。"),
    ("proxy", "执行环境", "代理不可用", r"the proxy \S+ is not usable", "检查代理进程和 CLI 使用的代理设置。"),
    ("local", "执行环境", "本机连接中断", r"(ECONNRESET|ECONNREFUSED) (127\.0\.0\.1|localhost|\[::1\]):", "检查本机服务及代理状态，回环地址不足以定位责任。"),
    ("auth", "账号或厂商", "身份验证失败", r"not logged in|login required|unauthorized|\bHTTP(?:/\d(?:\.\d)?)?\s+401\b", "检查原生 CLI 登录和账号权限。"),
    ("quota", "账号或厂商", "限流或配额不足", r"rate.limit(ed| exceeded)|insufficient_quota|\bHTTP(?:/\d(?:\.\d)?)?\s+429\b", "检查厂商配额和重试时间，避免反复重发。"),
    ("network", "网络或节点", "连接失败或超时", r"\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|connection timed out)\b|runtime host disconnected", "分开检查节点到中心、执行节点到厂商的连通性。"),
    ("app", "疑似产品缺陷", "CrossAgents 内部异常", r"(?s)(?=.*\b(crossagents[-_](hub|link|gui|orchestrator)|crates[\\/](hub|orchestrator)[\\/]src)\b).*\b(panicked at|internal invariant|assertion failed)\b", "在隔离目录中使用相同输入对比原生 CLI 和 CrossAgents，记录首个分歧。"),
    ("project", "项目或构建", "编译或测试失败", r"\b(?:could not compile|test result: FAILED|error\[E\d{4}\]|error TS\d{4})\b", "用相同工具链和输入单独运行失败目标，比较首个编译或测试错误。"),
    ("transport", "进程通信", "CLI 通信中断", r"connection closed \(code -32099\)", "检查同一时间的进程退出记录和节点连接，通信中断可能是进程崩溃的伴随现象。"),
    ("crash", "进程异常", "CLI 异常退出", r"\b(?:crashed|exited with (?:status|code)|exit code|exit status:?)\b(?!\s*0\b)", "核对原生 CLI 的退出码、资源限制和版本，单次退出无法确认根因。"),
    ("unknown", "证据不足", "会话报错", r".*", "对照同一账号、节点和输入下原生 CLI 的结果。没有依据时不要推断责任。"),
]
VENDORS = {"codex","claude","gemini","cursor","with","qoder","antigravity","codebuddy","opencode","copilot"}
def classify(raw):
    text = str(raw)[:8192]
    for key, category, symptom, pattern, hint in RULES:
        if re.search(pattern, text, re.I):
            signal = re.search(r"\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ENOMEM|ENOSPC|HTTP 401|HTTP 429|exit code [1-9][0-9]{0,9})\b", text, re.I)
            return dict(kind=key, category=category, symptom=symptom, hint=hint,
                        signal=signal[0].upper() if signal else ("-32099" if key=="transport" else ""))


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=True, sort_keys=True).encode()).hexdigest()


def version(value):
    return value if isinstance(value, str) and re.fullmatch(r"v?\d+\.\d+(?:\.\d+){0,2}", value) else "未知"


def hub(path, payload=None):
    # Talk only to the injected Hub. Never follow redirects or use a proxy.
    url = urllib.parse.urlsplit(os.environ["CROSSAGENTS_URL"])
    conn = http.client.HTTPConnection(url.hostname, url.port, timeout=4)
    try:
        conn.request("GET" if payload is None else "POST", "/v1/" + path,
                     None if payload is None else json.dumps(payload),
                     {"Content-Type":"application/json", "Authorization":"Bearer " + os.environ["CROSSAGENTS_TOKEN"]})
        res = conn.getresponse()
        if not 200 <= res.status < 300:
            raise OSError("Hub unavailable")
        return json.loads(res.read(12 << 20))
    finally:
        conn.close()


def read(path):
    try:
        return hub(path)
    except (OSError, ValueError, KeyError, http.client.HTTPException):
        return {}


def node_of(agent):
    return agent.get("node") or "local"


def find_agent(agents, uid):
    return next((a for a in agents if a["id"] == uid), {})


def eligible(source, peer):
    return bool(source and peer and source["id"] != peer["id"] and source.get("cwd")
                and source.get("cwd") == peer.get("cwd") and node_of(source) == node_of(peer)
                and peer.get("status") == "idle" and peer.get("plugin") != "external"
                and not (source.get("archived_at") or peer.get("archived_at")))


def machine(node):
    os_name = node.get("os", "")
    arch = node.get("arch", "")
    return [os_name if os_name in ("windows","linux","macos") else "未知",
            arch if arch in ("x86_64","aarch64","arm","x86") else "未知"]


def plugin_info(plugins, vendor):
    p = next((p for p in plugins if p.get("name") == vendor), {})
    cli = p.get("cli", p)
    status = cli.get("version_status")
    return {"installed": cli.get("installed"), "version": version(cli.get("version")),
            "protocol":status if status in ("known_good","protocol_failed") else None,
            "checking":cli.get("self_checking") is True}


def probe(vendor):
    nodes = read("nodes").get("nodes", [])
    out = []
    for n in nodes[:32]:
        online = n.get("online", False)
        row = dict(node=n["id"], machine=machine(n), online=online,
                   canCheck=online and vendor in VENDORS and (bool(n.get("local")) or "plugin_ops" in n.get("capabilities",[])),
                   reported=plugin_info(n.get("plugins", []), vendor))
        # Read the same inventory API as the desktop. Never run user commands.
        if online and len(out) < 6:
            path = "plugins" if n.get("local") else "plugins?node=" + urllib.parse.quote(n["id"], safe="")
            data = read(path)
            if "plugins" in data:
                row["hub"] = plugin_info(data["plugins"], vendor)
        out.append(row)
    return out


def percent(value, total=100):
    if all(type(v) in (int,float) and math.isfinite(v) for v in [value,total]) and 0 <= value <= total and total > 0:
        return round(100 * value / total, 1)


def metrics(node):
    if not node:
        return {}
    try:
        if node.get("local"):
            total, used, free = shutil.disk_usage(Path(os.environ["CROSSAGENTS_EXTENSION_DATA"]))
            values = {"disk":percent(used,total)}
            if Path("/proc/meminfo").exists():
                mem = {p[0]:int(p[1]) for p in (line.split() for line in Path("/proc/meminfo").read_text().splitlines()) if len(p)>1}
                values["ram"] = percent(mem["MemTotal:"] - mem["MemAvailable:"],mem["MemTotal:"])
            return values
        # Passive opt-in integration. No collector trigger, node commands or access to owner credentials.
        path = Path(os.environ["CROSSAGENTS_EXTENSION_DATA"]).parent / "node-monitor" / "snapshot.json"
        if path.is_symlink() or path.parent.is_symlink():
            return {}
        with path.open("rb") as f:
            sample = json.loads(f.read(131072))["records"][node["id"]]
        age = time.time() - sample["at"]
        if not 0 <= age <= 20 or not node.get("connected_at") or sample["connected"] != node["connected_at"]:
            return {}
        s = sample["sample"]
        gpu = max((percent(g.get("load")) for g in s.get("gpus",[]) if percent(g.get("load")) is not None),default=None)
        return dict(cpu=percent(s.get("cpu")),ram=percent(s.get("used"),s.get("total")),
                    disk=percent(s.get("diskUsed"),s.get("diskTotal")),gpu=gpu, age=round(age))
    except (OSError, KeyError, ValueError, TypeError, AttributeError, OverflowError):
        return {}
