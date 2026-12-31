"""Only prepared, explicitly approved reports can leave the Hub."""
import json
import os
import re
import subprocess
import urllib.parse
from evidence import digest

REPO = "L1nkkkk/CrossAgents"
API = "repos/" + REPO + "/issues"


def report(item, fields):
    e = item["evidence"]
    title = "[Bug] " + e["symptom"] + (" · " + e["signal"] if e["signal"] else "")
    body = "\n".join([
        "## 环境", "Hub " + e["hub"] + " · " + " ".join(e["machine"]) + " · " + e["vendor"] + " " + e["cli"],
        "", "## 最小复现步骤", fields.get("steps", "").strip() or "待补充",
        "", "## 期望结果", fields.get("expected", "").strip() or "待补充",
        "", "## 实际结果", title[6:],
        "", "## 对照与复现频率", fields.get("control", "").strip() or "尚未验证",
        "", "## 排查方向", e["category"] + "（仅初筛，根因未确认）。" + e["hint"],
        "", "诊断编号 CA-DIAG-" + item["tag"],
    ])
    return dict(title=title, body=body, approved=digest([item["id"],title,body]))


def github(endpoint, data=None):
    # Allow only the fixed gh command, with no Hub token in its environment.
    env = {k:v for k,v in os.environ.items() if k in ("PATH","HOME","USERPROFILE","APPDATA","SystemRoot","SYSTEMROOT","XDG_CONFIG_HOME","GH_CONFIG_DIR","HTTPS_PROXY","NO_PROXY")}
    env.update(GH_PROMPT_DISABLED="1", GH_NO_UPDATE_NOTIFIER="1")
    args = ["gh", "api", "--hostname", "github.com", endpoint]
    if data is not None:
        args.extend(["--method", "POST", "--input", "-"])
    p = subprocess.run(args, input=json.dumps(data).encode() if data is not None else b"",
                       capture_output=True, env=env, timeout=10, check=True)
    return json.loads(p.stdout)


def link(issue):
    n = issue["number"]
    if type(n) is not int or n <= 0 or issue.get("pull_request"):
        raise ValueError()
    return {"number":n, "state":"closed" if issue.get("state") == "closed" else "open"}


def lookup(item):
    marker = "CA-DIAG-" + item["tag"]
    q = 'repo:' + REPO + ' is:issue in:body "' + marker + '"'
    data = github("search/issues?" + urllib.parse.urlencode({"q":q}))
    for match in data["items"]:
        if marker in (match.get("body") or ""):
            return link(match)
    if data.get("incomplete_results") or data.get("total_count") != 0:
        raise ValueError()
    return None


class SubmissionUnknown(Exception):
    """GitHub may already have accepted the request."""


def sync(item, post=None):
    if item.get("issue"):
        return link(github(API + "/" + str(item["issue"]["number"])))
    found = lookup(item)
    if found or not post:
        return found
    try:
        return link(github(API, dict(title=post["title"], body=post["body"])))
    except Exception as exc:
        raise SubmissionUnknown() from exc


def validate(item, fields):
    prepared = report(item, fields)
    if prepared["approved"] != fields.get("approved"):
        raise ValueError()
    for k in ("steps","expected","control"):
        value = fields.get(k,"").strip()
        if not value or value in ("待补充","尚未验证"):
            raise ValueError()
        if re.search(r"(?i)(?:bearer\s|(?:password|secret|token|api[_-]?key)\s*[:=]|gh[pousr]_|sk-[\w-]{10}|/home/|/Users/|[a-z]:[\\/]|https?://|(?:\d{1,3}\.){3}\d{1,3})",value):
            raise ValueError()
    return prepared
