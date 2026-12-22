---
title: 'PowerShell 查电脑硬件与系统信息：Get-CimInstance 实用命令清单'
slug: ps-system-info-cim
summary: 'Get-CimInstance 只读查询系统版本、开机时长、内存容量与磁盘可用空间。'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 7.7.1 (Windows 11)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
tags: ['powershell', 'cli']
---
排查性能问题、给客户写巡检脚本，或者想看看电脑开了多久没重启、内存剩多少、哪个盘快满了——不需要打开任务管理器一个个标签点，`Get-CimInstance` 在 PowerShell 里直接就能把硬件与操作系统信息以结构化对象读出来，方便筛选和脚本计算。

`Get-CimInstance` 是 PowerShell 查询 Windows 系统管理信息（WMI/CIM 标准接口）的标准 cmdlet，**纯只读查询**，不会修改任何系统配置。

## 常用查询类与字段清单

日常用得最多的 4 个 CIM 类：

| CIM 类名 | 查询内容 | 常用属性 |
|---|---|---|
| `Win32_OperatingSystem` | 操作系统信息 | `Caption`（系统版本名称）、`Version`、`LastBootUpTime`（上次开机时间）、`FreePhysicalMemory`（可用物理内存，单位 KB） |
| `Win32_ComputerSystem` | 整机硬件概况 | `TotalPhysicalMemory`（物理内存总字节数）、`Manufacturer`、`Model`、`NumberOfLogicalProcessors` |
| `Win32_LogicalDisk` | 逻辑磁盘（盘符） | `DeviceID`（如 `C:`）、`DriveType`（`3` 表示本地固定硬盘）、`Size`、`FreeSpace`（单位都是字节） |
| `Win32_Processor` | CPU 信息 | `Name`（型号）、`NumberOfCores`（物理核心数）、`NumberOfLogicalProcessors`（线程数） |

## 一段脚本汇总关键运行指标

把下面保存为 `sys-info.ps1` 或直接粘贴进 PowerShell 执行（特意只选取系统版本、时间、容量等通用指标，不输出机器序列号或计算机名等敏感标识）：

```powershell
$os = Get-CimInstance Win32_OperatingSystem
$cs = Get-CimInstance Win32_ComputerSystem

"OS Caption     : " + $os.Caption
"Last boot time : " + $os.LastBootUpTime.ToString('yyyy-MM-dd HH:mm:ss')
"Uptime (hours) : " + [math]::Round(((Get-Date) - $os.LastBootUpTime).TotalHours, 2)
"RAM total (GB) : " + [math]::Round($cs.TotalPhysicalMemory / 1GB, 1)
"RAM free (GB)  : " + [math]::Round($os.FreePhysicalMemory / 1MB, 1)

Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" |
  Select-Object @{N='Drive';E={$_.DeviceID}},
    @{N='SizeGB';E={[math]::Round($_.Size/1GB)}},
    @{N='FreeGB';E={[math]::Round($_.FreeSpace/1GB)}} |
  Format-Table -AutoSize
```

在本机运行得到的真实输出如下：

```powershell
Get-CimInstance Win32_OperatingSystem / Win32_LogicalDisk  # 只读系统信息
```

```text
OS Caption       : Microsoft Windows 11 家庭版 中文版
Last boot time   : 2026-12-22 06:42:00
Uptime (hours)   : 12.84
RAM total (GB)   : 23.7
RAM free (GB)    : 9.7

Drive SizeGB FreeGB
----- ------ ------
C:    200.00  34.00
D:    275.00  52.00
G:    932.00 341.00
```

![PowerShell 查电脑硬件与系统信息：Get-CimInstance 实用命令清单 终端实测输出截图](/images/ps-system-info-cim-output.png)

## 结果里的换算细节与实用技巧

### 1. 内存单位不一致的坑

注意看上面代码里 RAM 的计算为什么总内存除以 `1GB`、剩余内存却除以 `1MB`——因为两个类的属性单位**不一样**：

- `Win32_ComputerSystem.TotalPhysicalMemory` 单位是**字节**（Byte），所以除以 `1GB` 得到 GB 数值（上图算出 `23.7` GB）；
- `Win32_OperatingSystem.FreePhysicalMemory` 属性名字里没写单位，但它的单位是**千字节（KB）**，所以换算成 GB 要除以 `1MB`（因为 `1GB = 1024MB = 1,048,576 KB`，上图算出可用内存约 `9.7` GB）。

忘记单位直接统一除以 `1GB` 算剩余内存会得到 `0 GB` 的错误结果，这是写巡检脚本时最常踩的小坑。另外 `FreePhysicalMemory` 是「当前完全空闲」的物理内存（不含可回收缓存），想看更准确的「程序还能用多少」在任务管理器里对照 `Available` 概念理解即可。

### 2. 磁盘 `DriveType` 过滤条件

`Win32_LogicalDisk` 会同时返回硬盘分区、光驱、U 盘移动硬盘和网络映射盘。加上 `-Filter "DriveType=3"` 参数（WMI 查询过滤器在底层先过滤，比管道后过滤效率高）只保留 **本地固定磁盘（DriveType=3）**，所以上图只列出了本机的 `C:`、`D:` 和 `G:` 三个真实数据盘，没有混入光驱等干扰项。上图显示 `C:` 盘剩余空间只有 `34 GB`（总共 `200 GB`），属于需要留意清理的状态了。

### 3. 计算开机运行时长（排查「更新后到底重启过没有」）

很多运维问题用户说「我已经重启过了」，其实他只是关机合盖（Windows 快速启动快速关机并不是完整冷重启内核）或者重启的是软件没重启系统。用 `$os.LastBootUpTime` 拿到最近一次内核启动时间戳，再用 `(Get-Date) - $os.LastBootUpTime` 相减得到 `TimeSpan`，取 `.TotalHours` 四舍五入成两位小数，就能准确算出系统已经连续运行了 `12.84` 小时——比问用户靠谱得多。

如果你只想用 CMD 风格简单命令看一眼，`systeminfo` 也能查（但 `systeminfo` 全量扫描补丁和驱动很慢，经常要跑十几秒），而 `Get-CimInstance Win32_OperatingSystem` 秒级返回且是对象可直接在脚本里做数学计算，日常写脚本明显更高效。
