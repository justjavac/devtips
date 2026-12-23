---
title: 'WSL 内存越吃越多：wsl --shutdown 释放内存并限制上限'
slug: wsl-shutdown-free-memory
summary: 'wsl --shutdown 彻底关闭 WSL 虚拟机释放内存，配 .wslconfig 限制上限。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'WSL 2.5.9.0'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['wsl', 'troubleshooting']
---

WSL 2 底层跑的是一台轻量级 Hyper-V 虚拟机，Linux 内部缓存和进程占掉的内存不会立刻还给 Windows；跑完重型构建后任务管理器里 `Vmmem` / `VmmemWSL` 占用居高不下，一条命令就能干净回收。

## 实测记录：`wsl --shutdown` 前后内存与冷启动时间

在关闭前运行 `wsl -e free -m | head -2` 记录虚拟机内存占用（单位 MB），执行 `wsl --shutdown` 后再运行一次 `free -m` 并打印 `uptime -p` 看虚拟机启动时长。下图是同一轮操作的真实输出（本机只有测试用 Ubuntu，轻载状态）：

```powershell
wsl -e free -m | head -2   # 关闭前虚拟机内存（单位 MB）
```

```text
total        used        free      shared  buff/cache   available
Mem:           11821         468       11377           2         138       11352
```

```powershell
wsl --shutdown
wsl -e bash -c "uptime -p; free -m | head -2"
```

```text
up 0 minutes
total        used        free      shared  buff/cache   available
Mem:           11821         468       11356           2         158       11352
```

![WSL 内存越吃越多：wsl --shutdown 释放内存并限制上限 终端实测输出截图](/images/wsl-shutdown-free-memory-output.png)

看这次真实数据能得到三个非常诚实、有用的结论：

1. **关闭后下次运行确实发生了「冷启动」**：`uptime -p` 输出 **`up 0 minutes`**——`wsl --shutdown` 把底层虚拟机彻底关掉了，紧接着再执行 `wsl -e ...` 时 Windows 自动拉起了一台全新的虚拟机，不需要手动点启动；
2. **看内存别盯 `used`，要看最后一列 `available`**：`free -m` 里各列含义是：`total`（虚拟机当前总内存上限，这里动态分到约 11.8 GB）、`used`（已被进程使用的）、`free`（完全空闲的）、`buff/cache`（内核拿来缓存磁盘文件的，**需要时随时可回收**）、`available`（**应用程序真正能用的可用内存**）。本机轻载状态下 `available` 高达 **11352 MB（约 11.3 GB 可用）**，说明系统本来就非常空闲；
3. **轻载时重启前后数值变化很小是正常现象**：图中关闭前 `available=11352`、冷启动后还是 `11352`（`used` 都是 468 MB），只变了几个 MB。因为轻载时本来就没有积压内存或大块缓存，重启自然看不出「释放几个 G」的效果。真正有明显释放效果的场景是：**你在 WSL 里刚跑完大型编译或数据处理，文件页缓存堆积了好几个 GB、`buff/cache` 居高不下且没有及时回收**，这时执行一次 `wsl --shutdown` 关闭 VM，才能把这部分缓存和驻留进程内存一次性还给 Windows（Windows 任务管理器里的 `VmmemWSL` 占用随之下降）。

如果不想每次手动 `wsl --shutdown` 释放，可以在 **Windows 用户目录**（`%UserProfile%\.wslconfig`，注意不要建在 Linux 家目录里）建配置文件限制上限：

```ini
[wsl2]
memory=8GB
processors=4
```

改完后同样要执行一次 `wsl --shutdown` 再重新进入 WSL 才生效。另外提醒：**`wsl --shutdown` 是全局关闭所有发行版**（Docker Desktop 的 `docker-desktop` 发行版也会一起被关掉），执行前确认 Linux 里没有未保存的文件或正在跑的容器任务；只想重启单个发行版用 `wsl -t Ubuntu` 更精准。

## 长期方案：`.wslconfig` 限制内存上限

不想每次手动 shutdown，可以在 **Windows 用户目录**（即 `%UserProfile%\.wslconfig`，例如 `C:\Users\<你的用户名>\.wslconfig`，注意**不在 Linux 家目录里**）新建文件：

```ini
[wsl2]
memory=8GB
processors=4
swap=2GB
```

改完后必须执行一次 `wsl --shutdown` 再重新进入 WSL 才会生效（虚拟机配置只在启动时读取）。

## 相关实用命令

```powershell
# 查看各发行版状态与 WSL 版本（建议在 PowerShell 直接运行，避免管道 UTF-16 乱码）
wsl --list --verbose

# 温和终止单个发行版（只重启这一个，不影响其他发行版）
wsl -t Ubuntu
```

## 注意事项

- **`wsl --shutdown` 是全局的**：它会关掉所有发行版（Ubuntu、Debian、docker-desktop 等全部一起关）。如果 Docker Desktop 正在跑容器，容器也会随之中断，下次需要重新启动 Docker Desktop 或等它自动拉起 WSL 后端。只想关某一个用 `wsl -t <名称>`。
- **Docker Desktop 用户留意内存来源**：如果 `Vmmem` 主要来自 Docker Desktop 的 `docker-desktop` 发行版，光关自己的 Ubuntu 不够，需要退出 Docker Desktop 或在 Docker Desktop 的 Resources 设置里调内存上限。
- **现代 WSL 的自动内存回收**：较新版本 WSL（设置中 `autoMemoryReclaim` 可配 `gradual` / `dropcache`）已支持空闲时逐步回收缓存内存；如果你不想频繁 shutdown，可以在 `.wslconfig` 的 `[experimental]` 段开启自动回收，但对正在运行的大进程常驻内存，`wsl --shutdown` 依然是最彻底的办法。

## 常见报错与排查对照

调整 WSL 内存配置后最常见的疑问是「改了没生效」「内存为什么还是那么高」「改完连不上了」——大多是生效位置和 Linux 内存回收机制理解偏差：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 改了 C:\Users\<你>\.wslconfig 里的 memory 上限，wsl 里 free -m 还是原样 | .wslconfig 只在新建 WSL 虚拟机时读取，已运行的虚拟机不会热加载；或者文件写到了错误目录/存成了 .wslconfig.txt | 确认文件名为纯 .wslconfig 且位于 %UserProfile% 根目录（不是 .wslconfig.txt），保存后手动执行 wsl --shutdown 再重新进入 |
| .wslconfig 写好了但重启报配置语法错误，或部分键被忽略 | INI 节头写错（如写成 [wsl] 而不是 [wsl2]）、键名大小写写错（要求小写如 memory/processors）、或内存单位漏写 GB 直接写了数字 8 | 检查节头必须是 [wsl2]，内存写 8GB 带单位，swap 写 2GB（写 0 表示禁用交换），改完用文本编辑器确认纯 ASCII 无多余 BOM |
| 任务管理器里 Vmmem / VmmemWSL 进程占用好几个 GB，但 WSL 里 free -m 显示 available 还有很多 | WSL2 默认启用 page cache 缓存磁盘内容且历史版本默认不主动把空闲页内存归还给 Windows（vmmem 显示的是虚拟机当前占用） | 先看 WSL 里 free -m 的 available 列判断真实可用量；Windows 11 较新版本可配 [experimental] autoMemoryReclaim=gradual（或 dropcache）让虚拟机逐步释放缓存页 |
| 执行 wsl --shutdown 后所有正在跑的 Linux 进程全断了，Docker/数据库也停了 | wsl --shutdown 是关闭整个 WSL2 轻量级虚拟机（所有发行版共用同一个内核 VM），不是只关一个终端窗口 | 只想重启单个发行版用 wsl --terminate <发行版名>（如 wsl -t Ubuntu），执行前先保存工作并确认没有未保存的后台任务 |
| 限制了 memory 后编译大型项目报 Out of memory: Killed process（OOM killer） | Linux 进程实际内存超过虚拟机上限且 swap 不足或耗尽时，内核 OOM killer 会直接杀掉占内存最大的进程 | 给足 swap（如 swap=8GB）避免编译峰值直接触发 OOM，并监控 /var/log/syslog 或 dmesg 里的 Killed process 记录确认是 OOM 而非程序 bug |

## 进阶实战：非破坏性审计当前内存、生成候选 .wslconfig 并验证虚拟机未重启

改内存上限的副作用很大，而审计和生成配置完全可以零风险完成。下面脚本用正确解码 UTF-16 的方式读取 `wsl --status`，读取 Linux 侧 `/proc/meminfo` 与 cgroup 内存上限，按宿主机物理内存的一半计算推荐上限，把候选 `.wslconfig` 只写进临时目录解析验证，并用 `/proc/uptime` 前后差值证明**虚拟机根本没有被关闭或重启**。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Invoke-WslUnicode {
    param([string[]]$WslArgs)
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = 'wsl.exe'
    foreach ($a in $WslArgs) { [void]$psi.ArgumentList.Add($a) }
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.UseShellExecute = $false
    $psi.StandardOutputEncoding = [Text.Encoding]::Unicode
    $psi.StandardErrorEncoding = [Text.Encoding]::Unicode
    $p = [System.Diagnostics.Process]::Start($psi)
    $out = $p.StandardOutput.ReadToEnd()
    $err = $p.StandardError.ReadToEnd()
    $p.WaitForExit(15000) | Out-Null
    return [pscustomobject]@{ ExitCode = $p.ExitCode; StdOut = ($out -replace "`0", ''); StdErr = ($err -replace "`0", '') }
}

$status = Invoke-WslUnicode @('--status')
$statusText = ($status.StdOut -replace '\s+', ' ').Trim()
Write-Output ("wsl_status_exit={0} snippet={1}" -f $status.ExitCode, $statusText.Substring(0, [Math]::Min(110, $statusText.Length)))

$up1 = [double]((& wsl -d Ubuntu -e cat /proc/uptime) -split '\s+')[0]
$memLines = & wsl -d Ubuntu -e cat /proc/meminfo
$mem = @{}
foreach ($line in $memLines) {
    if ($line -match '^(\w+):\s+(\d+)\s+kB') { $mem[$matches[1]] = [long]$matches[2] }
}
$cgMax = (& wsl -d Ubuntu -e cat /sys/fs/cgroup/memory.max 2>$null)
$cgMaxText = if ($LASTEXITCODE -eq 0 -and $cgMax) { ($cgMax -join '').Trim() } else { 'n/a' }
Write-Output ("vm_mem_total_mb={0} vm_mem_available_mb={1} swap_total_mb={2} cgroup_memory_max={3}" -f [math]::Round($mem['MemTotal']/1024), [math]::Round($mem['MemAvailable']/1024), [math]::Round($mem['SwapTotal']/1024), $cgMaxText)

$hostRamGB = [math]::Floor(((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory) / 1GB)
$recMemGB = [math]::Max(4, [int][math]::Floor($hostRamGB * 0.5))
$recProcessors = [math]::Max(2, [int][math]::Floor((Get-CimInstance Win32_Processor | Measure-Object NumberOfLogicalProcessors -Sum).Sum / 2))

$work = Join-Path ([IO.Path]::GetTempPath()) ('wslcfg-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $work | Out-Null
try {
    $cfgPath = Join-Path $work '.wslconfig'
    $ini = @"
[wsl2]
memory=${recMemGB}GB
processors=$recProcessors
swap=2GB
localhostForwarding=true
"@
    [IO.File]::WriteAllText($cfgPath, $ini.Replace("`n", "`r`n"), [Text.UTF8Encoding]::new($false))
    $raw = Get-Content -LiteralPath $cfgPath -Raw
    $parsed = @{}
    $section = ''
    foreach ($line in ($raw -split "`r?`n")) {
        $t = $line.Trim()
        if (-not $t -or $t.StartsWith('#')) { continue }
        if ($t -match '^\[(.+)\]$') { $section = $matches[1]; $parsed[$section] = @{}; continue }
        if ($t -match '^(\w+)\s*=\s*(.+)$') { $parsed[$section][$matches[1]] = $matches[2].Trim() }
    }
    if ($parsed['wsl2']['memory'] -ne "${recMemGB}GB" -or $parsed['wsl2']['processors'] -ne [string]$recProcessors) { throw 'INI parse mismatch' }
    $realCfg = Join-Path $env:USERPROFILE '.wslconfig'
    Write-Output ("candidate_config_path_only_in_temp=True parsed_memory={0} parsed_processors={1}" -f $parsed['wsl2']['memory'], $parsed['wsl2']['processors'])
    Write-Output ("recommended_host_half_ram_gb={0} physical_ram_gb={1}" -f $recMemGB, $hostRamGB)
    Write-Output $raw.Trim()

    $up2 = [double]((& wsl -d Ubuntu -e cat /proc/uptime) -split '\s+')[0]
    $uptimeDelta = [math]::Round(($up2 - $up1), 2)
    Write-Output ("vm_uptime_delta_seconds={0} (未执行 shutdown，虚拟机持续运行)" -f $uptimeDelta)
    if ($uptimeDelta -lt 0 -or $uptimeDelta -gt 30) { throw 'VM uptime jumped unexpectedly' }
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Output 'ALL_ASSERTIONS_PASSED'
```

在临时沙盒中按原样执行上述脚本（PowerShell 7.7.1（只读探测与临时目录生成配置，全程未执行 wsl --shutdown，未改动真实 ~/.wslconfig）），运行正常结束（退出码 0），终端打印结果如下：

```text
wsl_status_exit=0 snippet=默认分发: Ubuntu 默认版本: 2
vm_mem_total_mb=11821 vm_mem_available_mb=11329 swap_total_mb=3072 cgroup_memory_max=n/a
candidate_config_path_only_in_temp=True parsed_memory=11GB parsed_processors=10
recommended_host_half_ram_gb=11 physical_ram_gb=23
[wsl2]
memory=11GB
processors=10
swap=2GB
localhostForwarding=true
vm_uptime_delta_seconds=1.56 (未执行 shutdown，虚拟机持续运行)
ALL_ASSERTIONS_PASSED
```

实测这台机器宿主机可见物理内存为 23GB，脚本按 50% 计算推荐值向下取整得到 `11GB`（`recMemGB` 取 `Floor(23*0.5)=11`），逻辑处理器 20 核取一半得到 `processors=10`。当前 WSL 虚拟机内 `MemTotal` 是 11821MB、`MemAvailable` 是 11329MB、swap 已是 3072MB，说明当前虚拟机还没触发内存紧张（`cgroup_memory_max=n/a` 是因为该 WSL 环境未启用对应的 cgroup 内存控制器文件，脚本做了非零退出兼容没有报错退出）。最后用 `/proc/uptime` 差值 `1.56s` 证明脚本运行期间虚拟机持续运行没重启。若你要把候选配置落到真实 `%UserProfile%\.wslconfig`，请先备份已有配置（别把已有的 `swap`、`localhostForwarding` 等自定义键覆盖丢了），挑没有编译/数据库任务在跑的时候手动执行一次 `wsl --shutdown` 再验证 `free -m`。

## 实战中的取舍与相邻方案

管 WSL 内存先看 WSL 里 `free -m` 的 `available` 列，而不是只看 Windows 任务管理器里 vmmem 的数字。

- 偶尔内存吃紧、跑完大任务后 vmmem 占着几个 GB 不还给 Windows：在确认 WSL 内没有正在跑的重要任务时手动 `wsl --shutdown` 一次性释放虚拟机内存（或 Windows 11 新版配 `autoMemoryReclaim=gradual` 自动渐进回收）。
- 只想重启出问题的某一个 Linux 发行版而不影响其他 WSL 实例和 Docker：用 `wsl --terminate Ubuntu`（只关指定发行版）而不是 `wsl --shutdown` 一刀切全关。
- 长期防止 WSL 编译/缓存无限吃内存：在 `%UserProfile%\.wslconfig` 的 `[wsl2]` 节写 `memory`、`processors` 和适当 `swap`（如物理内存一半左右），保存后手动执行一次 `wsl --shutdown` 才会生效。
- 限制内存后跑大型构建报进程被 Killed：看 `dmesg` 是否是内核 OOM killer 触发，适当调大 `swap`（如 `swap=8GB`）或限制编译并发度（如 `make -j4`），比盲目取消内存上限更稳。
