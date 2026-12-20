---
title: 'WSL 内存越吃越多：wsl --shutdown 释放内存并限制上限'
slug: wsl-shutdown-free-memory
summary: 'wsl --shutdown 彻底关闭 WSL 虚拟机释放内存，配 .wslconfig 限制上限。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'WSL 2.5.9.0'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['wsl', '内存', '排障', 'Windows']
---

WSL 2 底层跑的是一台轻量级 Hyper-V 虚拟机，Linux 内部缓存和进程占掉的内存不会立刻还给 Windows；跑完重型构建后任务管理器里 `Vmmem` / `VmmemWSL` 占用居高不下，一条命令就能干净回收。

## 立即释放内存

在 **PowerShell** 或 **CMD** 里执行（不要在 WSL 自己的终端里关自己）：

```powershell
# 先看哪些发行版还在运行（注意确认没有没保存的工作）
wsl --list --running

# 关闭所有正在运行的 WSL 发行版与底层虚拟机
wsl --shutdown
```

执行后效果：

1. 所有 WSL 会话（包括 Windows Terminal 里开着的 Ubuntu 标签页）会被终止，未保存的编辑器缓冲区会丢。
2. `VmmemWSL` / `vmmem` 进程占用的内存被释放回 Windows。
3. **下次再敲 `wsl` 或运行 `wsl -e ...` 时会自动冷启动一个全新的虚拟机**，不需要手动点「启动」。

本机（WSL 2.5.9.0）实测了完整闭环：执行 `wsl --shutdown` 后等待 2 秒，再运行 `wsl -e bash -c "echo cold-start-ok && uptime -p"`，输出为：

```text
cold-start-ok
up 0 minutes
```

`uptime` 显示 0 分钟，证明这确实是一台重新冷启动的全新 VM，而不是旧会话复用。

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
