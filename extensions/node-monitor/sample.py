"""No commands or node selectors are accepted from the panel."""
import json
import os
import time
from pathlib import Path
from linux import sample


def snapshot(path):
    try:
        with path.open("rb") as f:
            obj = json.loads(f.read(131072))
        if isinstance(obj, dict) and isinstance(obj.get("at"), (int, float)):
            return obj
    except (OSError, ValueError):
        pass
    return {}


def main():
    data = Path(os.environ["CROSSAGENTS_EXTENSION_DATA"])
    installed = (data / "collector.enabled").is_file()
    start = time.time()
    if installed:
        # PathChanged observes close-write even if a previous request file already exists.
        with (data / "request").open("ab"):
            pass
    try:
        local = sample()
    except (OSError, IndexError, ValueError, KeyError):
        local = None
    remote = {}
    if installed:
        deadline = time.monotonic() + 8
        while True:
            remote = snapshot(data / "snapshot.json")
            if remote.get("at", 0) >= start - 2:
                break
            if time.monotonic() >= deadline:
                remote = {}
                break
            time.sleep(0.15)
    print(json.dumps(dict(local=local, installed=installed, remote=remote, now=time.time())))


if __name__ == "__main__":
    main()
