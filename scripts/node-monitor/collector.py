"""User-installed companion for a Linux Hub. NOT part of the extension.
The trigger carries no input. Only the operator's allowlist and fixed probes are used.
"""
import concurrent.futures
import http.client
import json
import os
from pathlib import Path
import re
import shlex
import tempfile
import time

BASE = Path(__file__).resolve().parent
HOME = Path.home() / ".crossagents"
DATA = HOME / "extension-data" / "node-monitor"
PROBES = {"windows": "windows.ps1", "macos": "macos.sh", "linux": "linux.py"}


def hub(path, payload=None):
    # Local owner API; never follow redirects, use proxy env, forward credentials or log bodies.
    conn = http.client.HTTPConnection("127.0.0.1", 7420, timeout=10)
    try:
        conn.request("GET" if payload is None else "POST", "/v1/" + path,
                     None if payload is None else json.dumps(payload),
                     {"Content-Type": "application/json",
                      "Authorization": "Bearer " + (HOME / "token").read_text().strip()})
        resp = conn.getresponse()
        if resp.status != 200:
            raise OSError("Hub unavailable")
        return json.loads(resp.read(4 << 20))
    finally:
        conn.close()


def permitted(nodes, allowed):
    return [n for n in nodes if not n.get("local") and n.get("online")
            and re.fullmatch(r"[0-9a-fA-F-]{36}", n["id"])
            and n["os"] in PROBES and allowed.get(n["id"]) == n["os"]]


def collect(node):
    out = {"connected": node["connected_at"], "at": time.time()}
    try:
        command = (BASE / PROBES[node["os"]]).read_text(encoding="utf-8")
        if node["os"] == "linux":
            command = "/usr/bin/python3 -I -c " + shlex.quote(command)
        result = hub("nodes/" + node["id"] + "/exec", {"command": command, "timeout_secs": 7})
        if result.get("timed_out"):
            out["error"] = "timeout"
        elif result.get("exit_code") != 0:
            out["error"] = "probe"
        else:
            raw = result["stdout"]
            if len(raw) > 8192:
                raise ValueError()
            data = json.loads(raw, parse_constant=lambda _: None)
            if not isinstance(data, dict) or not isinstance(data.get("total"), (int, float)):
                raise ValueError()
            out["sample"] = data
    except (ValueError, KeyError, TypeError, OSError, http.client.HTTPException):
        out["error"] = "unavailable"
    return node["id"], out


def main():
    os.umask(0o077)
    if not (DATA / "collector.enabled").is_file():
        return
    now = time.time()
    dest = DATA / "snapshot.json"
    if dest.exists() and now - dest.stat().st_mtime < 2:
        return
    allowed = json.loads((BASE / "allowed.json").read_text())
    try:
        nodes = permitted(hub("nodes")["nodes"], allowed)
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            records = dict(pool.map(collect, nodes))
        value = {"at": now, "records": records}
    except (ValueError, KeyError, TypeError, OSError, http.client.HTTPException):
        value = {"at": now, "error": "hub"}
    with tempfile.NamedTemporaryFile(mode="w", dir=DATA, delete=False) as tmp:
        json.dump(value, tmp)
    os.replace(tmp.name, dest)


if __name__ == "__main__":
    main()
