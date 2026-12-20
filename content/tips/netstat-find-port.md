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

## 实测记录：从监听端口一路查到真实进程名

在 PowerShell 里先用 `netstat -ano` 列出所有 `LISTENING` 状态的行（最后一列数字就是 PID），挑出其中前几个真实存在的 PID（这里是 `1984`、`4`、`1692`）交给 `Get-Process` 查询它们的程序名。下面两组输出是同一次连续查询的结果：

```powershell
netstat -ano | findstr LISTENING   # 最后一列为 PID
```

```text
TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1984
TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4
TCP    0.0.0.0:1073           0.0.0.0:0              LISTENING       1692
TCP    0.0.0.0:2227           0.0.0.0:0              LISTENING       10372
TCP    0.0.0.0:5040           0.0.0.0:0              LISTENING       14868
```

```powershell
Get-Process -Id 1984,4,1692 | Select-Object Id, ProcessName
```

```text
Id ProcessName
  -- -----------
1692 services   
1984 svchost    
   4 System
```

![Windows 端口被占用：netstat 找到 PID 再查出进程名（纯只读） 终端实测输出截图](/images/netstat-find-port-output.png)

把上下两组输出按 PID 对起来看：

| PID | 实测查到的进程名 | 在示例里监听的端口 | 能不能随便结束它？ |
|---|---|---|---|
| `1984` | `svchost` | `135`（RPC 系统服务） | **不能**，结束系统服务宿主进程可能导致系统功能异常或蓝屏 |
| `4` | `System` | `445`（Windows 文件共享 SMB） | **绝对不能**，这是内核 System 进程 |
| `1692` | `services` | `1073` | **不能**，属于 Windows 系统服务管理组件 |

这个对照正好说明了一个安全习惯：**网上很多教程教「`netstat -ano` 查一下然后 `taskkill /F /PID` 强杀」，省略了查进程名这一步是很危险的**。Windows 上很多低位端口（135、139、445、5040 等）本来就是系统占用的，照着教程只按 PID 或按端口列表第一行盲杀很容易误伤系统。只有查出来是你自己启动的 `node`、`python`、`java`、开发服务器或数据库进程时，才用 `Stop-Process -Id <PID>`（先不加 `-Force` 让它正常退出）处理。

想用纯 PowerShell 一条命令把端口和进程名直接并列显示出来，可以执行：

```powershell
Get-NetTCPConnection -State Listen | Select-Object -First 15 LocalAddress, LocalPort, OwningProcess, @{Name='ProcessName';Expression={(Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName}} | Format-Table -AutoSize
```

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
