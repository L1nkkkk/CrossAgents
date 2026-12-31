"""Exercise the packaged plugin in a disposable Hub with no external agents."""
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time


def check(exe, package, home):
    (home / "config.toml").write_text("[hub]\nport = 0\n")
    with (home / "hub.log").open("wb") as log:
        proc = subprocess.Popen([exe, "hub", "run"], stdout=log, stderr=log,
                                env={**os.environ, "CROSSAGENTS_HOME": str(home)})
        try:
            deadline = time.monotonic() + 20
            while True:
                try:
                    status = json.loads((home / "hub.json").read_bytes())
                    assert status["pid"] == proc.pid
                    token = (home / "token").read_text().strip()
                    break
                except (OSError, ValueError):
                    if proc.poll() is not None or time.monotonic() > deadline:
                        raise
                    time.sleep(0.1)

            def request(path, data=None, raw=False):
                conn = http.client.HTTPConnection("127.0.0.1", status["port"], timeout=10)
                try:
                    conn.request("GET" if data is None else "POST", "/v1/" + path,
                                 None if data is None else json.dumps(data),
                                 {"Authorization": "Bearer " + token, "Content-Type": "application/json"})
                    response = conn.getresponse()
                    result = response.read()
                    assert 200 <= response.status < 300, (response.status, result[:250])
                    return result if raw or not result else json.loads(result)
                finally:
                    conn.close()

            print("Hub", request("info")["version"])
            assert package["name"] == "canvas"
            files = package["files"]
            base = "extensions/canvas/"
            pending = request(base + "import", {"files": files})
            fingerprint = pending["pending"]["version"]["fingerprint"]
            approved = request(base + "enable", {"fingerprint": fingerprint})
            current = approved["current"]
            assert approved["enabled"] and current["fingerprint"] == fingerprint
            assert current["gui_entry"] == "gui/index.js" and not current["tools"]
            assert "conversation" in str(current["prompts"]) and "lead" in str(current["prompts"])
            for path in ("gui/index.js", "gui/runtime.js"):
                asset = request(base + "assets/" + fingerprint + "/" + path, raw=True)
                assert asset == files[path].encode()
            print("Import, approval, prompt groups, entry and renderer match", fingerprint)
            request(base + "disable", {})
            request("shutdown", {})
            proc.wait(timeout=8)
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=8)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        check(sys.argv[1], json.loads(Path(sys.argv[2]).read_bytes()), Path(tmp))
