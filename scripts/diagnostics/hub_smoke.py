"""Import a bundle into a disposable loopback Hub; never connect to the person's Hub."""
import http.client
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def wait_for(read):
    deadline = time.monotonic() + 15
    while time.monotonic()<deadline:
        try:
            data = read()
            if data:
                return data
        except (OSError, ValueError):
            pass
        time.sleep(.15)
    raise TimeoutError("Hub did not finish in time")


def smoke(exe, bundle, home):
    config = "[hub]\nport = 0\n"
    if len(sys.argv) > 3:
        command = json.dumps([str(Path(sys.argv[3]).resolve())])
        config += f'[plugins.mock]\ncommand = {command}\nmodels = ["mock-opus"]\n'
    (home/"config.toml").write_text(config)
    log = (home/"smoke.log").open("wb")
    proc = subprocess.Popen([exe, "hub", "run"], env={**os.environ,"CROSSAGENTS_HOME":str(home)},
                            stdout=log, stderr=log)
    try:
        status = wait_for(lambda:json.loads((home/"hub.json").read_bytes()))
        assert status["pid"] == proc.pid
        token = (home/"token").read_text().strip()
        def request(path, data=None):
            conn = http.client.HTTPConnection("127.0.0.1",status["port"],timeout=8)
            try:
                conn.request("GET" if data is None else "POST", "/v1/"+path, None if data is None else json.dumps(data),
                             {"Content-Type":"application/json","Authorization":"Bearer "+token})
                response = conn.getresponse()
                raw = response.read()
                if not 200 <= response.status < 300:
                    raise AssertionError((response.status,raw[:430]))
                return json.loads(raw) if raw else {}
            finally:
                conn.close()
        print("Hub",request("info")["version"])
        def install(expected=None):
            payload = dict(files=bundle["files"])
            if expected:
                payload["expected"]=expected
            info=request("extensions/diagnostics/import",payload)
            fingerprint=info["pending"]["version"]["fingerprint"]
            approved=request("extensions/diagnostics/enable",dict(fingerprint=fingerprint))
            assert approved["enabled"] and approved["current"]["fingerprint"] == fingerprint
            return fingerprint
        def call(action, **args):
            accepted=request("extensions/diagnostics/tools/manage",dict(input=dict(action=action,**args)))
            def poll():
                data=request("extensions/calls/"+accepted["call_id"])
                return data if data["status"] not in ("running","pending","queued") else None
            result=wait_for(poll)
            assert result["status"]=="ok", (result["status"],result.get("error"),result.get("stderr","")[:180])
            return result["output"]
        previous=install()
        assert call("list")["items"]==[]
        assert call("settings",metrics=True)["metrics"]
        if len(sys.argv) > 3:
            def create(name):
                return request("agents",dict(name=name,plugin="mock",model="mock-opus",cwd=str(home),profile={},config={}))["id"]
            source,peer=create("source"),create("peer")
            request(f"agents/{peer}/messages",dict(text="ready"))
            wait_for(lambda:any(a["id"]==peer and a["status"]=="idle" for a in request("agents")["agents"]))
            assert call("watch", source=source, reviewer=peer, mode="once")["watch"]
            request(f"agents/{source}/messages",dict(text="[crash]"))
            def reviewed():
                result=call("list")
                return result if any(i["review"] in ("sent","unknown","skipped") for i in result["items"]) else None
            result=wait_for(reviewed)
            item=next(i for i in result["items"] if i["review"])
            print("Observed",len(result["items"]),"records", [(r["evidence"]["kind"], r["review"]) for r in result["items"]])
            assert item["evidence"]["kind"] in ("crash","transport")
            assert sum(i["review"]=="sent" for i in result["items"]) == 1
            assert item["source"]==source and item["review"]=="sent" and not result["watch"], item
            assert call("probe",id=item["id"])["nodes"]
            print("Mock CLI crash -> background record -> single reviewer -> node comparison OK")
        bundle["files"]["gui/index.js"] += "\n// smoke test only\n"
        install(previous)
        request("extensions/diagnostics/rollback",dict(fingerprint=previous))
        assert call("list")["metrics"]
        request("extensions/diagnostics/disable",{})
        print("Import, enable, manage, upgrade, rollback, persistent settings, disable OK")
    finally:
        if proc.poll() is None:
            try:
                request("shutdown",{})
                proc.wait(timeout=5)
            except Exception:
                proc.terminate()
        proc.wait(timeout=8)
        log.close()

if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp:
        smoke(sys.argv[1],json.loads(Path(sys.argv[2]).read_bytes()),Path(temp))
