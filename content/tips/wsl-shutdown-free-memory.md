---
title: 'WSL 内存越吃越多：wsl --shutdown 释放内存并限制上限'
slug: wsl-shutdown-free-memory
summary: 'wsl --shutdown 彻底关闭 WSL 虚拟机释放内存，配 .wslconfig 限制上限。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'WSL 2.5.9.0'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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
