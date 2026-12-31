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
    values = [int(v) for v in read("/proc/stat").splitlines()[0].split()[1:9]]
    return sum(values), sum(values[3:5])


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
            result = subprocess.run(["/usr/bin/nvidia-smi",
                "--query-gpu=name,utilization.gpu,temperature.gpu,memory.used,memory.total",
                "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=2)
            for line in result.stdout.splitlines():
                fields = line.rsplit(", ", 4)
                if len(fields) == 5:
                    name, load, temp, used, total = fields
                    gpus.append(dict(name=name, load=number(load), temp=number(temp),
                                     used=(number(used) * 1048576 if number(used) is not None else None),
                                     total=(number(total) * 1048576 if number(total) else None)))
        except (OSError, subprocess.TimeoutExpired):
            pass
    return max(temps, default=None), gpus


def sample():
    start, idle = cpu()
    mem = {line.split(":")[0]: int(line.split()[1]) * 1024
           for line in read("/proc/meminfo").splitlines() if ":" in line}
    disk = shutil.disk_usage("/")
    model = next((s.split(":", 1)[1].strip() for s in read("/proc/cpuinfo").splitlines()
                  if s.startswith("model name") and ":" in s), os.uname().machine)
    temp, gpus = sensors()
    time.sleep(0.32)
    end, idle_end = cpu()
    load = 100 * (1 - (idle_end - idle) / (end - start)) if end > start else None
    return dict(model=model, cores=os.cpu_count(), cpu=load, temp=temp, gpus=gpus,
                used=mem["MemTotal"] - mem["MemAvailable"], total=mem["MemTotal"],
                diskUsed=disk.used, diskTotal=disk.total, disk="/")


if __name__ == "__main__":
    print(json.dumps(sample()))
