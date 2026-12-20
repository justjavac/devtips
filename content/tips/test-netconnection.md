---
title: 'Test-NetConnection：测端口通不通，比 ping 更靠谱'
slug: test-netconnection
summary: 'Test-NetConnection -Port 测 TCP 端口连通性，比 ping 更可靠。'
category: network-security
tools: ['powershell']
toolVersion: 'PowerShell 5.1.26100（Windows 11 内置 cmdlet）'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['powershell', 'network']
---

「ping 得通但连不上」是网络排障里最常见的一幕：ping 走的是 ICMP 协议，而网站、数据库、SSH 走的是 TCP 端口。防火墙经常放行 ICMP（ping 通）却拦截特定端口（如 3306、5432、22），所以测服务可用性应该直接测 **TCP 端口**，Windows 自带的 `Test-NetConnection` 就是干这个的。

## 最简写法（只返回 True/False）

写脚本判断端口通不通时，加 `-InformationLevel Quiet` 让它只返回干净的布尔值，方便放进 `if` 判断：

```powershell
# 测网站的 443 HTTPS 端口（快速返回 True 或 False）
Test-NetConnection -ComputerName devtips.cn -Port 443 -InformationLevel Quiet

# 放到条件判断里
if (Test-NetConnection -ComputerName 127.0.0.1 -Port 8080 -InformationLevel Quiet -WarningAction SilentlyContinue) {
    Write-Host "本地 8080 端口服务正常监听且可连接"
} else {
    Write-Warning "8080 端口连不上"
}
```

（测多个本地端口时默认带 ICMP ping 探测，加 `-WarningAction SilentlyContinue` 可屏蔽因 ping 慢而打印的黄色警告文本。）

## 本机实测：开放端口与关闭端口的真实输出

### 1. 公网 443 端口测试

在本机执行 `Test-NetConnection -ComputerName devtips.cn -Port 443 -InformationLevel Quiet`，实际返回：

```text
True
```

### 2. 本机开放端口 vs 关闭端口的完整 Detailed 输出

本机动态起了一个监听 `127.0.0.1:1695` 的 TCP 服务，再测一个无人监听的端口 `9`（丢弃协议常用测试端口），用默认/`-InformationLevel Detailed` 输出对比：

**开放端口 `1695` 的实际关键字段：**
```text
ComputerName            : 127.0.0.1
RemoteAddress           : 127.0.0.1
RemotePort              : 1695
InterfaceAlias          : Loopback Pseudo-Interface 1
PingSucceeded           : True
TcpTestSucceeded        : True
```

**关闭端口 `9` 的实际输出（注意看前几行会打印一行红色的 TCP 连接失败提示，同时表格里两个 Succeeded 的值分道扬镳）：**

```text
警告: TCP connect to (127.0.0.1 : 9) failed
ComputerName            : 127.0.0.1
RemoteAddress           : 127.0.0.1
RemotePort              : 9
InterfaceAlias          : Loopback Pseudo-Interface 1
PingSucceeded           : True
PingReplyDetails (RTT)  : 0 ms
TcpTestSucceeded        : False
```

这组对比就是这篇文章最核心的一张图：

- `PingSucceeded : True` + `TcpTestSucceeded : False` → **网络层（ICMP ping）是通的，但目标端口没有服务在监听，或者被防火墙拦掉了 TCP 连接**（连接被拒绝或超时）；
- `TcpTestSucceeded : True` → TCP 三次握手成功建立，端口确实能连上（至于应用层协议对不对，它不管，只证明 TCP 通道通了）。

写脚本读取结果时，如果你用的不是 `-InformationLevel Quiet` 而是返回对象，直接读它的 `.TcpTestSucceeded` 属性（布尔值 `$true`/`$false`）：
```powershell
$r = Test-NetConnection -ComputerName 192.0.2.10 -Port 22 -WarningAction SilentlyContinue
if ($r.TcpTestSucceeded) { ... }
```

## 常用进阶用法

- **快捷命令别名 `tnc`**：PowerShell 里 `Test-NetConnection` 有内置短别名 `tnc`。手敲 `tnc devtips.cn -Port 443` 很快（注意看详情模式输出时别把 `TcpTestSucceeded` 和 `PingSucceeded` 看反了）。
- **测试本机特定网卡出口**：加 `-ConstrainInterface` 或查看输出中的 `InterfaceAlias`（例如 `vEthernet (WSL...)`）可以确认连接实际是从哪块网卡出去的，排查多网卡/双网卡/代理路由冲突时很有用。
- **超时时间与卡等**：`Test-NetConnection` 测试对端不可达（丢包型防火墙，不是拒绝型 `Connection refused`）的 TCP 端口时，默认 TCP SYN 重试会等**20 秒以上**才给出 `TcpTestSucceeded: False`。如果你只想 1–2 秒内快速判断，改用 .NET `TcpClient` 带超时控制更利落：

  ```powershell
  $client = New-Object System.Net.Sockets.TcpClient
  try {
      $iar = $client.BeginConnect('devtips.cn', 443, $null, $null)
      $ok = $iar.AsyncWaitHandle.WaitOne(1500, $false)  # 最多等 1500 毫秒
      if ($ok) { $client.EndConnect($iar); "端口可连接" } else { "连接超时（1500ms）" }
  } catch {
      "连接失败: $($_.Exception.InnerException.Message)"
  } finally {
      $client.Close()
  }
  ```

## 注意防火墙本机测试的局限

`Test-NetConnection` 是从你**当前这台机器**去连目标服务器——测试结果是「你这台机器到那台服务器端口」的连通性。如果公司内网同事能连、你家电脑连不上，只能说明中间链路或目标 IP 白名单对你的网络出口有限制，不能证明服务器对所有公网都不可达。
