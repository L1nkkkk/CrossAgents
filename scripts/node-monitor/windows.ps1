$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$os = Get-CimInstance Win32_OperatingSystem
$model = (Get-ItemProperty -LiteralPath 'HKLM:\HARDWARE\DESCRIPTION\System\CentralProcessor\0' -ErrorAction SilentlyContinue).ProcessorNameString
$disk = [IO.DriveInfo]::new($os.SystemDrive)
$load = (Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'" -ErrorAction SilentlyContinue).PercentProcessorTime
if ($null -eq $load) { $load = (Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue | Measure-Object LoadPercentage -Average).Average }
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
    foreach ($row in (& $smi --query-gpu=name,utilization.gpu,temperature.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>$null)) {
        $v = $row -split ',\s*'
        if ($v.Count -eq 5) {
            $gpus += @{ name=$v[0]; load=Convert-Metric $v[1]; temp=Convert-Metric $v[2]; used=Convert-Metric $v[3] 1MB; total=Convert-Metric $v[4] 1MB }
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
@{
    cpu=$load; temp=$temp; model=$model; cores=[Environment]::ProcessorCount
    used=([long]$os.TotalVisibleMemorySize - [long]$os.FreePhysicalMemory)*1KB
    total=[long]$os.TotalVisibleMemorySize*1KB; gpus=$gpus
    disk=$os.SystemDrive; diskTotal=$disk.TotalSize; diskUsed=$disk.TotalSize-$disk.TotalFreeSpace
} | ConvertTo-Json -Compress -Depth 4
