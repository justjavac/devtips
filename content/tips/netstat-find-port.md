---
title: 'Windows 端口被占用：netstat 找到 PID 再查出进程名（纯只读）'
slug: netstat-find-port
summary: 'netstat -ano 找 LISTENING 端口对应的 PID，再用 Get-Process 查出是谁占的端口。'
category: network-security
tools: ['powershell']
toolVersion: 'Windows 11 netstat / PowerShell 5.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['network', 'troubleshooting']
---

启动开发服务时最熟悉的报错：`Error: listen EADDRINUSE: address already in use 0.0.0.0:3000`（端口已被占用）。不管是 Java 后端、前端 Vite 还是数据库，遇到这个问题在 Windows 上分两步就能查出「到底是谁占着我的端口」——**这两步全是只读查询，不需要也不建议上来就盲目杀进程**。

## 两步定位占用进程（推荐流程）

### 第一步：用 `netstat` 查出占用指定端口的 PID

以查端口 `7897`（示例）或 `3000` 为例：

```powershell
# 在 CMD 或 PowerShell 中均可运行；:3000 前带冒号避免匹配到 13000、23000 等端口
netstat -ano | findstr LISTENING | findstr ":3000"
```

### 第二步：拿到最后的 PID 数字，查出对应的程序名

假设上一步最后一列的 PID 是 `1984`：

```powershell
Get-Process -Id 1984 | Select-Object Id, ProcessName, Path
```

如果 `Path` 为空（某些系统进程普通权限下读不到路径），只加 `Id, ProcessName` 也足够看出它是 `svchost`、`node`、`java` 还是 `python`。

## 本机真实输出示例

本机执行 `netstat -ano` 过滤 `LISTENING` 后的部分真实行（每一行最后一列就是 PID）：

```text
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1984
  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4
  TCP    0.0.0.0:1073           0.0.0.0:0              LISTENING       1692
  TCP    0.0.0.0:7897           0.0.0.0:0              LISTENING       44800
```

用 `Get-Process -Id 1984, 4, 1692` 查这几个真实 PID 对应的进程，本机实际返回：

```text
  Id ProcessName
  -- -----------
1692 services
1984 svchost
   4 System
```

看懂这几个 PID 会让你少踩大坑：

- **PID `4`（`System` 进程）占用了 `445` 端口**：`445` 是 Windows SMB 文件共享端口，被内核级 `System` 进程占用是正常现象，**千万别想着去结束它**！
- **PID `1984`（`svchost.exe`）占用 `135` 端口**：`svchost` 是 Windows 服务宿主进程，里面托管了系统 RPC 服务，同样不能乱杀。
- 只有当你查出占用端口的 PID 对应的是 `node`、`python`、`java` 或你自己以前开过没关掉的开发工具时，才可以去处理它。

## 纯 PowerShell 一行流：端口 + 进程名直接查出来

用 `Get-NetTCPConnection` 配合 `OwningProcess` 属性，一行命令直接把「监听端口」和「进程名」拼在一张表里，连中间抄 PID 都省了：

```powershell
Get-NetTCPConnection -State Listen |
  Select-Object LocalAddress, LocalPort, OwningProcess, @{Name='ProcessName';Expression={ (Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName }} |
  Sort-Object LocalPort -Unique
```

## 确认是僵尸进程后怎么结束它

确认这个 PID 是你自己启的测试进程、且不再需要它之后，用命令结束（`Stop-Process` 会关闭它，请先保存该进程里未完成的工作）：

```powershell
# 把 <PID> 换成你查到的数字
Stop-Process -Id <PID>

# 顽固卡死不响应正常关闭的进程才加 -Force：
Stop-Process -Id <PID> -Force
```

**千万不要**在没看清进程名的情况下照抄网上的 `taskkill /F /IM ...` 批量强杀——尤其是把占用 135/445 端口的系统进程杀掉，轻则蓝屏或断网共享失效，重则系统直接重启。

## 常见误区

- **`netstat` 找到的不止一行**：同一个端口可能同时有 IPv4（`0.0.0.0:3000`）和 IPv6（`[::]:3000`）两条监听记录，它们的 PID 通常是同一个进程（双栈监听），不必惊慌；只有最后一列 PID 不同才说明被不同进程占了。
- **TIME_WAIT 状态的连接占着端口吗**：在客户端频繁断连后，`netstat` 里会看到大量 `TIME_WAIT` 状态的条目（它位于本地短暂端口上，状态列不是 `LISTENING`）。筛选 `LISTENING` 状态就是为了只查正在监听服务的进程，不要把 `TIME_WAIT` 当成端口占用。
