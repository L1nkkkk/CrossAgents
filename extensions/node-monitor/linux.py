"""One read-only Linux host sample. Also runs as a standalone node probe."""
import json
import os
import shutil
import subprocess
import time
from pathlib import Path


def read(path):
    try:
        return Path(path).read_text().strip()
    except OSError:
        return ""


def cpu():
    ticks = {}
    for line in read("/proc/stat").splitlines():
        if not line.startswith("cpu"):
            break
        name, *fields = line.split()
        values = [int(v) for v in fields[:8]]
        ticks[name] = (sum(values), sum(values[3:5]))
    return ticks


def busy(before, after):
    if not before or not after or after[0] <= before[0] or after[1] < before[1]:
        return None
    return round(max(0, 100 * (1 - (after[1] - before[1]) / (after[0] - before[0]))), 1)


def traffic():
    # Whole disks only. Omit virtual bridges, loopback, partitions and container peers.
    net, disk = {}, {}
    for line in read("/proc/net/dev").splitlines()[2:]:
        name, _, fields = line.partition(":")
        name = name.strip()
        values = fields.split()
        if len(values) >= 9 and (Path("/sys/class/net") / name / "device").exists():
            net[name] = (int(values[0]), int(values[8]))
    for line in read("/proc/diskstats").splitlines():
        fields = line.split()
        if len(fields) >= 10 and (Path("/sys/block") / fields[2] / "device").exists() and not fields[2].startswith("sr"):
            disk[fields[2]] = (int(fields[5]) * 512, int(fields[9]) * 512)
    return net, disk


def rates(first, last, elapsed):
    keys = first.keys() & last.keys()
    if not keys or elapsed <= 0:
        return None, None
    return tuple(round(sum(last[k][i] - first[k][i] for k in keys) / elapsed)
                 if all(last[k][i] >= first[k][i] for k in keys) else None for i in range(2))


def number(value):
    try:
        return float(value)
    except (ValueError, TypeError):
        return None


def sensors():
    temps, gpus = [], []
    for hw in Path("/sys/class/hwmon").glob("hwmon*"):
        driver = read(hw / "name")
        if driver in ("coretemp", "k10temp", "zenpower", "cpu_thermal", "cpu-thermal"):
            for f in hw.glob("temp*_input"):
                t = number(read(f))
                if t and 0 < t < 130000:
                    temps.append(t / 1000)
        elif driver == "amdgpu":
            device = hw / "device"
            t = number(read(hw / "temp1_input"))
            gpus.append(dict(name="AMD GPU", load=number(read(device / "gpu_busy_percent")),
                             temp=t / 1000 if t else None,
                             used=number(read(device / "mem_info_vram_used")),
                             total=number(read(device / "mem_info_vram_total"))))
    for zone in Path("/sys/class/thermal").glob("thermal_zone*"):
        if read(zone / "type") in ("x86_pkg_temp", "cpu-thermal", "cpu_thermal"):
            t = number(read(zone / "temp"))
            if t and 0 < t < 130000:
                temps.append(t / 1000)
    if Path("/usr/bin/nvidia-smi").exists():
        try:
            query = "name,utilization.gpu,temperature.gpu,memory.used,memory.total"
            extra = ",power.draw,power.limit,clocks.current.graphics,clocks.current.memory,fan.speed,utilization.encoder,utilization.decoder"
            for suffix in (extra, ""):
                result = subprocess.run(["/usr/bin/nvidia-smi", "--query-gpu=" + query + suffix,
                    "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=1.5)
                if not result.returncode:
                    break
            for line in result.stdout.splitlines():
                fields = line.split(", ")
                if len(fields) in (5, 12):
                    name, load, temp, used, total, *options = fields
                    details = dict(zip(("watts", "powerLimit", "clock", "memoryClock", "fan", "encode", "decode"), map(number, options)))
                    gpus.append(dict(name=name, load=number(load), temp=number(temp),
                                     **details,
                                     used=(number(used) * 1048576 if number(used) is not None else None),
                                     total=(number(total) * 1048576 if number(total) else None)))
        except (OSError, subprocess.TimeoutExpired):
            pass
    return max(temps, default=None), gpus


def sample():
    start = cpu()
    net, io = traffic()
    mark = time.monotonic()
    mem = {line.split(":")[0]: int(line.split()[1]) * 1024
           for line in read("/proc/meminfo").splitlines() if ":" in line}
    disk = shutil.disk_usage("/")
    model = next((s.split(":", 1)[1].strip() for s in read("/proc/cpuinfo").splitlines()
                  if s.startswith("model name") and ":" in s), os.uname().machine)
    temp, gpus = sensors()
    time.sleep(0.32)
    end = cpu()
    net2, io2 = traffic()
    dt = time.monotonic() - mark
    rx, tx = rates(net, net2, dt)
    rd, wr = rates(io, io2, dt)
    load = busy(start.get("cpu"), end.get("cpu"))
    ids = [int(k[3:]) for k in end if k[3:].isdigit()]
    cores = [busy(start.get("cpu%d" % i), end.get("cpu%d" % i)) for i in range(min(128, max(ids, default=-1)+1))]
    tasks = read("/proc/loadavg").split()
    return dict(model=model, cores=os.cpu_count(), cpu=load, temp=temp, gpus=gpus,
                perCore=cores, readRate=rd, writeRate=wr, rx=rx, tx=tx,
                uptime=number(read("/proc/uptime").partition(" ")[0]),
                processes=sum(1 for p in Path("/proc").iterdir() if p.name.isdigit()),
                threads=number(tasks[3].partition("/")[2]) if len(tasks)>3 else None,
                swapTotal=mem.get("SwapTotal"), swapUsed=mem.get("SwapTotal",0)-mem.get("SwapFree",0),
                used=mem["MemTotal"] - mem["MemAvailable"], total=mem["MemTotal"],
                diskUsed=disk.used, diskTotal=disk.total, disk="/")


if __name__ == "__main__":
    print(json.dumps(sample()))
