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

## 实测记录：TCP 端口关闭与正常时的字段对照

用 Windows 内置的 `Test-NetConnection` 分别测试一个无人监听的端口（`9`）和正常提供 HTTPS 服务的 `443` 端口，观察 `PingSucceeded`、`TcpTestSucceeded` 以及 `-InformationLevel Quiet` 的返回值。

```powershell
Test-NetConnection -ComputerName 127.0.0.1 -Port 9 -InformationLevel Detailed
```

```text
ComputerName            : 127.0.0.1
RemoteAddress           : 127.0.0.1
RemotePort              : 9
PingSucceeded           : True
TcpTestSucceeded        : False
# 提示: TCP connect to (127.0.0.1 : 9) failed
```

```powershell
Test-NetConnection -ComputerName devtips.cn -Port 443 -InformationLevel Quiet
```

```text
True
```

![Test-NetConnection：测端口通不通，比 ping 更靠谱 终端实测输出截图](/images/test-netconnection-output.png)

测试 TCP 端口比单纯 ping 更贴近真实服务可用性，看结果时把两个布尔字段组合起来判断：

| PingSucceeded | TcpTestSucceeded | 代表什么 | 下一步怎么查 |
|---|---|---|---|
| `True` | `False`（上面端口 9 的结果） | 主机回显 ping 有回应，但 **TCP 端口连不上** | 服务没起或没监听该端口、安全组/防火墙拦截 TCP 端口；`ping` 通不代表服务可用 |
| `False` | `False` | ping 和 TCP 都不通（注意有些服务器禁了 ICMP 但业务端口正常，反过来要先确认安全组） | 检查 IP、路由、是否断网，或直接用 TCP 测试复核 |
| `True` | `True`（如 443 端口测得 `True`） | TCP 三次握手成功建立，端口服务可达 | 网络层和端口层正常，若还有问题往应用协议层查（如证书、鉴权、HTTP 路径） |

脚本里写自动判断时加 `-InformationLevel Quiet -WarningAction SilentlyContinue` 只取干净的 `True` / `False`，避免额外警告干扰输出解析。另外提醒：测对端完全丢包不可达的端口时，`Test-NetConnection` 默认可能要等 20 秒以上 TCP 重试才返回 `False`，批量扫多个端口时可以用 .NET `TcpClient` 设置 1500ms 超时会快得多。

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
