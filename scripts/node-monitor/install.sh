#!/bin/sh
# Run as the Linux Hub owner, with a reviewed mapping of node UUID to OS.
set -eu
umask 077
base="$HOME/.local/share/crossagents-node-monitor"
data="$HOME/.crossagents/extension-data/node-monitor"
units="$HOME/.config/systemd/user"
src=$(cd "$(dirname "$0")" && pwd)
case "$HOME" in *[!a-zA-Z0-9_./-]*) exit 1;; esac
test "$(id -u)" != 0
test -r "$HOME/.crossagents/token"
test -n "$1"
python3 -I - "$1" <<'PY'
import json,sys,uuid
nodes=json.load(open(sys.argv[1]))
if not isinstance(nodes,dict) or not nodes or len(nodes)>8 or not all(
    str(uuid.UUID(k))==k and v in ("macos","windows","linux") for k,v in nodes.items()):
    raise SystemExit("Expected 1 to 8 node UUIDs mapped to OS names")
PY
mkdir -p "$base" "$data" "$units"
for file in collector.py macos.sh windows.ps1; do
    install -m 600 "$src/$file" "$base/$file"
done
install -m 600 "$src/../../extensions/node-monitor/linux.py" "$base/linux.py"
install -m 600 "$1" "$base/allowed.json"
cat >"$units/crossagents-node-monitor.path" <<EOF
[Unit]
Description=Watch for CrossAgents node dashboard requests

[Path]
PathChanged=$data/request

[Install]
WantedBy=default.target
EOF
cat >"$units/crossagents-node-monitor.service" <<EOF
[Unit]
Description=CrossAgents hardware snapshot

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I -B $base/collector.py
TimeoutStartSec=30
UMask=0077
NoNewPrivileges=yes
RestrictAddressFamilies=AF_INET AF_UNIX
EOF
touch "$data/request"
systemctl --user daemon-reload
systemctl --user enable --now crossagents-node-monitor.path
touch "$data/collector.enabled"
