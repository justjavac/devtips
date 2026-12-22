---
title: 'Get-NetIPConfiguration：一条命令看全 IP、默认网关与 DNS 服务器'
slug: get-netipconfiguration-dns
summary: 'PowerShell 原生结构化查看指定网卡的 IP、网关和 DNS，比解析 ipconfig 文本稳。'
category: network-security
tools: ['powershell']
toolVersion: 'PowerShell 5.1 / 7.7.1 (Windows)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
tags: ['network', 'powershell']
---
要查本机 IP 地址、默认网关和 DNS 服务器地址，很多人的第一反应是 `ipconfig /all`。但 `ipconfig` 输出的一大段纯文本不仅长，而且**标签文字跟随系统语言变化**（中文系统是「IPv4 地址」「默认网关」「DNS 服务器」，英文系统是 `IPv4 Address`、`Default Gateway`），写 PowerShell 脚本提取字段时一换语言正则匹配就全失效。

PowerShell 原生的 **`Get-NetIPConfiguration`** 直接把 IP、网关、DNS 打包成结构化的对象，用属性名读取，全球语言通用，不写一行正则就能精确取出。

## 最简单的用法

```powershell
# 查看所有网卡的网络配置概览（自动排成格式化对象表）
Get-NetIPConfiguration

# 只看指定接口（比如无线网卡 WLAN 或以太网）的详情
Get-NetIPConfiguration -InterfaceAlias "WLAN" | Format-List
```

## 本机实测：提取 WLAN 网卡的四个关键字段

`Get-NetIPConfiguration` 返回对象里有些字段是嵌套对象（比如 `IPv4Address` 里面还有 `.IPAddress` 子属性、`DNSServer` 里面有 `.ServerAddresses` 数组），下面用几行清晰的属性访问把值直接取出来拼接打印：

```powershell
$c = Get-NetIPConfiguration -InterfaceAlias 'WLAN'
"InterfaceAlias : " + $c.InterfaceAlias
"IPv4 Address   : " + ($c.IPv4Address.IPAddress -join ', ')
"DefaultGateway : " + $c.IPv4DefaultGateway.NextHop
"DNS Servers    : " + ($c.DNSServer.ServerAddresses -join ', ')
```

在本机（WLAN 无线网卡）执行后真实输出如下：

```powershell
Get-NetIPConfiguration -InterfaceAlias "WLAN"
```

```text
InterfaceAlias : WLAN
IPv4 Address   : 192.168.1.104
DefaultGateway : 192.168.1.1
DNS Servers    : 119.29.29.29, 182.254.116.116
```

![Get-NetIPConfiguration：一条命令看全 IP、默认网关与 DNS 服务器 终端实测输出截图](/images/get-netipconfiguration-dns-output.png)

## 输出结果解读

上面四行真实输出清楚展示了本机 WLAN 的完整网络配置：

- **接口名**：`WLAN`；
- **本机 IPv4 地址**：`192.168.1.104`（局域网内网地址，同网段设备访问这个 IP）；
- **默认网关**：`192.168.1.1`（出口路由器内网地址）；
- **DNS 服务器列表**：`119.29.29.29, 182.254.116.116`（这两个是 DNSPod 的公共 DNS 服务器地址，通过 `-join ', '` 把数组拼成逗号分隔文本方便一眼读完）。

注意上面用了 `-join ', '` 把数组变成一行字符串：`IPAddress` 和 `ServerAddresses` 都是**数组类型**（一台电脑可能配多个 IP 或多个 DNS 服务器，数组类型保证单值和多值都能兼容处理）。如果你写脚本时直接 `"IP: " + $c.IPv4Address.IPAddress` 做字符串拼接，PowerShell 对数组转字符串默认用空格连接（前面讲过 `$OFS` 变量），能看但不如 `-join ', '` 规范可控。

## 实战脚本常用的几个扩展查询

### 1. 列出所有「正在使用 IPv4」的网卡（过滤掉没插网线/未连接的接口）

不带 `-InterfaceAlias` 运行时，没连接的虚拟接口可能显示 `X` 或空配置，加上过滤只看有 IPv4 地址的有效连接：

```powershell
Get-NetIPConfiguration |
  Where-Object { $_.IPv4Address } |
  Select-Object InterfaceAlias,
    @{ Name = 'IPv4'; Expression = { $_.IPv4Address.IPAddress } },
    @{ Name = 'Gateway'; Expression = { $_.IPv4DefaultGateway.NextHop } },
    @{ Name = 'DNS'; Expression = { $_.DNSServer.ServerAddresses -join ', ' } } |
  Format-Table -Wrap
```

这条命令在排查「我到底是插网线还是连 Wi-Fi 上网、代理或 VPN 抢没抢 DNS」时特别好用——一眼能看出 WLAN 和以太网各自的网关和 DNS 服务器分别指向谁。如果你的网卡 DNS 指向了一个陌生的内网 IP 或境外奇怪 IP 而你没手动改过，很可能是路由器 DHCP 下发的 DNS 或某些代理/VPN 软件改写了系统 DNS 设置。

### 2. 只单独查所有网卡的 DNS 服务器（最轻量查询）

```powershell
# 更轻量的专用命令：只查 DNS 客户端设置
Get-DnsClientServerAddress -AddressFamily IPv4 |
  Where-Object { $_.ServerAddresses.Count -gt 0 } |
  Select-Object InterfaceAlias, ServerAddresses
```

### 3. 和 `ipconfig /all` 各自什么时候用？

- 写 PowerShell 脚本需要**拿值做判断或拼接**时：用 `Get-NetIPConfiguration` / `Get-NetIPAddress`（属性名 `.IPAddress`、`.NextHop`、`.ServerAddresses` 固定不变，不受系统语言影响）；
- 肉眼想看**DHCP 租约到期时间、物理 MAC 地址、DHCP 服务器地址、DNS 后缀搜索域**等偏 DHCP 协议的详细信息时：`ipconfig /all` 把这些字段一股脑列出来看更方便（`Get-NetIPConfiguration` 主要聚焦 IP、网关和 DNS 这三组核心连接配置）。

另外如果你刚连上公司内网发现解析不了内部域名、想确认 DHCP 有没有正确下发 DNS，结合本站另一篇用 [nslookup 指定 DNS 服务器查询对比](/tips/nslookup/)的方法：先用这里查到的本机 DNS IP 跑 `nslookup 内部域名 <该DNS_IP>` 能通、直接 `nslookup 内部域名` 不通，就能锁定是本机 DNS 优先级或 hosts 文件覆盖问题。
