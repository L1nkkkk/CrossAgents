$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$os = Get-CimInstance Win32_OperatingSystem
$model = (Get-ItemProperty -LiteralPath 'HKLM:\HARDWARE\DESCRIPTION\System\CentralProcessor\0' -ErrorAction SilentlyContinue).ProcessorNameString
$disk = [IO.DriveInfo]::new($os.SystemDrive)
# Use deltas of the idle-time counters for both aggregate and per-CPU load.
function Read-ProcessorTicks {
    $ticks = @{}
    foreach ($c in (Get-CimInstance Win32_PerfRawData_PerfOS_Processor -ErrorAction SilentlyContinue)) {
        $ticks[$c.Name] = $c
    }
    return $ticks
}
function Get-BusyPercent($First, $Last) {
    if ($null -eq $First.PercentProcessorTime -or $null -eq $Last.PercentProcessorTime) { return $null }
    $elapsed = [long]$Last.Timestamp_Sys100NS - [long]$First.Timestamp_Sys100NS
    $idle = [long]$Last.PercentProcessorTime - [long]$First.PercentProcessorTime
    if ($elapsed -le 0 -or $idle -lt 0) { return $null }
    [math]::Round([math]::Max(0.0, 100.0 * (1.0 - $idle / $elapsed)), 1)
}
$first = Read-ProcessorTicks
$timer = [Diagnostics.Stopwatch]::StartNew()
$system = Get-CimInstance Win32_PerfFormattedData_PerfOS_System -ErrorAction SilentlyContinue
$memory = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory -ErrorAction SilentlyContinue
$io = Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter "Name='_Total'" -ErrorAction SilentlyContinue
$net = Get-CimInstance Win32_PerfFormattedData_Tcpip_NetworkInterface -ErrorAction SilentlyContinue
$volumes = @(foreach ($v in [IO.DriveInfo]::GetDrives()) {
    if ($v.DriveType -eq 'Fixed' -and $v.IsReady) {
        @{ name=$v.Name.TrimEnd('\'); used=$v.TotalSize-$v.TotalFreeSpace; total=$v.TotalSize }
    }
})
$temp = $null
foreach ($monitor in 'LibreHardwareMonitor','OpenHardwareMonitor') {
    if (Get-Process -Name $monitor -ErrorAction SilentlyContinue) {
        $sensors = Get-CimInstance -Namespace "root/$monitor" -ClassName Sensor -Filter "SensorType='Temperature'" -ErrorAction SilentlyContinue
        $temp = ($sensors | Where-Object { $_.Name -match '^CPU (Package|Core|CCD|Die|Tctl)' -and $_.Value -gt 0 -and $_.Value -lt 130 } | Measure-Object Value -Maximum).Maximum
        if ($null -ne $temp) { break }
    }
}
function Convert-Metric([string]$Text, [long]$Scale = 1) {
    if ($Text -match '^\d+(\.\d+)?$') { [double]$Text * $Scale }
}
$gpus = @()
$smi = Join-Path $env:SystemRoot 'System32\nvidia-smi.exe'
if (Test-Path -LiteralPath $smi) {
    $basic = 'name,utilization.gpu,temperature.gpu,memory.used,memory.total'
    $fields = "$basic,power.draw,power.limit,clocks.current.graphics,clocks.current.memory,fan.speed,utilization.encoder,utilization.decoder"
    $rows = & $smi "--query-gpu=$fields" --format=csv,noheader,nounits 2>$null
    if ($LASTEXITCODE -ne 0) { $rows = & $smi "--query-gpu=$basic" --format=csv,noheader,nounits 2>$null }
    foreach ($row in $rows) {
        $v = $row -split ',\s*'
        if ($v.Count -in 5,12) {
            $gpus += @{
                name=$v[0]; load=Convert-Metric $v[1]; temp=Convert-Metric $v[2]
                used=Convert-Metric $v[3] 1MB; total=Convert-Metric $v[4] 1MB
                watts=Convert-Metric $v[5]; powerLimit=Convert-Metric $v[6]
                clock=Convert-Metric $v[7]; memoryClock=Convert-Metric $v[8]
                fan=Convert-Metric $v[9]; encode=Convert-Metric $v[10]; decode=Convert-Metric $v[11]
            }
        }
    }
}
if (!$gpus.Count) {
    $engines = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction SilentlyContinue
    $peak = $engines | Group-Object { $_.Name -replace '^pid_\d+_', '' } | ForEach-Object {
        ($_.Group | Measure-Object UtilizationPercentage -Sum).Sum
    } | Measure-Object -Maximum
    $names = (Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue).Name
    if ($names) { $gpus += @{ name=($names -join ' / '); load=$peak.Maximum; source='engine' } }
}
if ($timer.ElapsedMilliseconds -lt 450) { Start-Sleep -Milliseconds (450 - $timer.ElapsedMilliseconds) }
$last = Read-ProcessorTicks
$load = Get-BusyPercent $first['_Total'] $last['_Total']
if ($null -eq $load) {
    $load = (Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'" -ErrorAction SilentlyContinue).PercentProcessorTime
}
$perCore = @(foreach ($k in ($last.Keys | Where-Object { $_ -match '^\d+$' } | Sort-Object { [int]$_ } | Select-Object -First 128)) {
    Get-BusyPercent $first[$k] $last[$k]
})
@{
    cpu=$load; temp=$temp; model=$model; cores=[Environment]::ProcessorCount
    perCore=$perCore; uptime=$system.SystemUpTime; processes=$system.Processes; threads=$system.Threads
    committed=$memory.CommittedBytes; commitLimit=$memory.CommitLimit
    readRate=$io.DiskReadBytesPersec; writeRate=$io.DiskWriteBytesPersec
    rx=($net | Measure-Object -Property BytesReceivedPersec -Sum).Sum
    tx=($net | Measure-Object -Property BytesSentPersec -Sum).Sum
    volumes=$volumes
    used=([long]$os.TotalVisibleMemorySize - [long]$os.FreePhysicalMemory)*1KB
    total=[long]$os.TotalVisibleMemorySize*1KB; gpus=$gpus
    disk=$os.SystemDrive; diskTotal=$disk.TotalSize; diskUsed=$disk.TotalSize-$disk.TotalFreeSpace
} | ConvertTo-Json -Compress -Depth 4
