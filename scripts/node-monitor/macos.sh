#!/bin/sh
# Use stock macOS tools. No sudo, powermetrics or developer tools required.
set -eu
export LC_ALL=C
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
summary=$(top -l 2 -s 1 -n 0)
cpu=$(printf '%s\n' "$summary" | awk '/CPU usage:/ {gsub("%","",$7); if ($7 ~ /^[0-9.]+$/) v=100-$7} END {print v==""?"null":v}')
counts=$(printf '%s\n' "$summary" | awk '/^Processes:/ {p=$2+0; for(i=2;i<=NF;i++) if($i ~ /^threads/) t=$(i-1)+0} END{if(p>0) printf ",\"processes\":%d",p; if(t>0) printf ",\"threads\":%d",t}')
uptime=$(sysctl -n kern.boottime | awk -v now="$(date +%s)" '/sec =/ {if ($4+0>0 && $4+0<=now) print now-($4+0)}')
model=$(sysctl -n machdep.cpu.brand_string | tr -cd 'A-Za-z0-9 ._()+-')
cores=$(sysctl -n hw.logicalcpu)
total=$(sysctl -n hw.memsize)
used=$(vm_stat | awk -v total="$total" '
NR==1 {page=$8+0}
/^Pages free:/ {free=$3+0; ok=1}
/^Pages speculative:/ {spec=$3+0}
/^Pages inactive:/ {inactive=$3+0}
END {if(page && ok) printf "%.0f", total-(free+spec+inactive)*page; else print "null"}')
disk=$(df -k /System/Volumes/Data | awk 'END {if ($2>0) printf "%.0f, \"diskUsed\":%.0f",$2*1024,($2-$4)*1024; else print "null"}')
gpu=$(ioreg -r -c IOAccelerator -l | awk -F '"Device Utilization %"=' 'NF>1 && $2 ~ /^[0-9]+/ {print $2+0;exit}')
temp=null
for helper in /opt/homebrew/bin/osx-cpu-temp /usr/local/bin/osx-cpu-temp; do
  if [ -x "$helper" ]; then
    temp=$("$helper" | awk '{if($1+0>0 && $1+0<130)print $1+0;else print "null"}')
    break
  fi
done
printf '{"cpu":%s,"temp":%s,"model":"%s","cores":%s,"total":%s,"used":%s,"disk":"/Data","diskTotal":%s,"gpus":[{"name":"GPU","load":%s}],"uptime":%s%s}\n' \
  "$cpu" "${temp:-null}" "$model" "$cores" "$total" "$used" "$disk" "${gpu:-null}" "${uptime:-null}" "$counts"
