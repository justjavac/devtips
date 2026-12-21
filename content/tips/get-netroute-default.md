---
title: 'Get-NetRoute 查默认路由：看懂本机流量实际走哪块网卡出去'
slug: get-netroute-default
summary: '用 Get-NetRoute 查 0.0.0.0/0 默认路由与 Metric，判断流量出口优先级。'
category: network-security
tools: ['powershell']
toolVersion: 'PowerShell 5.1 / 7.7.1 (Windows)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
tags: ['network', 'powershell']
---
Windows 电脑上同时有 Wi-Fi、有线网线、WSL 虚拟网卡、VPN 或代理软件 TUN 虚拟网卡时，你经常会困惑：「我现在访问一个网站，流量到底是从 Wi-Fi 出去的，还是被某条虚拟网卡半路截胡了？」

Windows 路由选择的总原则就一句话：**先看路由前缀最长匹配，匹配不到就走默认路由 `0.0.0.0/0`（IPv4 兜底路由）；有多条默认路由时，Metric（跃点数值）小的优先**。用 PowerShell 的 `Get-NetRoute` 可以直接把默认路由表拉出来看。

## 查看默认路由并按优先级排序

```powershell
Get-NetRoute -DestinationPrefix '0.0.0.0/0' |
  Sort-Object RouteMetric |
  Format-Table InterfaceAlias, NextHop, RouteMetric, InterfaceMetric -AutoSize
```

- `0.0.0.0/0`：代表「所有目标 IPv4 地址」，也就是默认网关路由（网络前缀长度为 0 时掩码全是 0，匹配一切地址）；
- `NextHop`：下一跳地址——真正的流量先发给这个网关 IP（或虚拟网卡网关）。

## 本机实测默认路由表

在本机（同时连着 WLAN 无线网络和 Mihomo 代理虚拟网卡）执行上面的查询，真实输出如下：

```powershell
Get-NetRoute -DestinationPrefix '0.0.0.0/0' | Sort-Object RouteMetric
```

```text

InterfaceAlias NextHop     RouteMetric InterfaceMetric
-------------- -------     ----------- ---------------
Mihomo         198.18.0.2            0 
WLAN           192.168.1.1           0 35
```

![Get-NetRoute 查默认路由：看懂本机流量实际走哪块网卡出去 终端实测输出截图](/images/get-netroute-default-output.png)

## 读表结果：哪条路由赢，流量就走哪张网卡

上面抓到的两条默认路由对比非常有代表性：

| InterfaceAlias（网卡名） | NextHop（下一跳网关） | RouteMetric | InterfaceMetric | 优先级解读 |
|---|---|---|---|---|
| `Mihomo` | `198.18.0.2` | `0` | （空/默认最小级） | 排在第一行，优先级最高——所有没命中更具体路由的公网流量**默认交给代理虚拟网卡**接管 |
| `WLAN` | `192.168.1.1` | `0` | `35` | 物理 Wi-Fi 网卡，下一跳是家里/公司的无线路由器 `192.168.1.1`，权重数值高于代理虚拟网卡 |

这正好解释了很多人的疑惑：「为什么我把系统代理关了，浏览器或命令行还是像挂着代理一样？因为有些代理软件开启的是 **TUN 模式（虚拟网卡接管）**，它是在**三层网络路由表**里把默认路由权重调高抢流量，跟你在 Windows 设置里关不关『代理服务器』开关根本没关系！」只要看到默认路由表里排第一的 `InterfaceAlias` 是某个虚拟网卡（而不是你的 `WLAN` 或 `以太网`），就能断定流量正在被 TUN 虚拟网卡接管。

## 怎么算「真正的优先级」：RouteMetric + InterfaceMetric

Windows 选默认路由实际比较的是 **RouteMetric 与 InterfaceMetric 相加后的总跃点数**（如果管理员显式设置了固定接口跃点；如果没设固定值，`InterfaceMetric` 由系统自动根据链路速度计算——比如有线千兆网自动权重比 Wi-Fi 小，有线默认比无线优先）。

想直接算好总权重并排好序，在命令里加一列计算属性：

```powershell
Get-NetRoute -DestinationPrefix '0.0.0.0/0' |
  Select-Object InterfaceAlias, NextHop, RouteMetric, InterfaceMetric,
    @{ Name = 'EffectiveMetric'; Expression = { $_.RouteMetric + $_.InterfaceMetric } } |
  Sort-Object EffectiveMetric | Format-Table -AutoSize
```

### 改权重让流量强制走有线/指定网卡（谨慎操作）

如果默认权重不合你意（例如想让有线网卡优先于 Wi-Fi），可以在「设置 → 网络和 Internet → 高级网络设置」里改网卡的跃点，或用管理员 PowerShell 设置接口跃点数（`Set-NetIPInterface -InterfaceAlias '以太网' -InterfaceMetric 5`）。改之前建议先 `Get-NetIPInterface` 记下原来自动的权重值方便还原。

## 如何验证某一次连接实际走了哪块网卡、源 IP 是什么

路由表看的是静态规则，想验证某次**实际建立的连接**从哪块网卡、用哪个本地源 IP 发出去的，有两个直接的办法：

1. 用 `Test-NetConnection`（加上 `-InformationLevel Detailed`）查目标端口，输出里会直接列出 **`InterfaceAlias`** 和 **`SourceAddress`**（测试方法见本站 [Test-NetConnection 测 TCP 端口连通性](/tips/test-netconnection/)）；
2. 用 `route print -4` 命令查看完整的 IPv4 路由表（包含路由前缀匹配顺序、网关和接口跃点总列表，老牌但直观）；如果去查**更具体的内网网段**（比如 `10.x.x.x` 走 VPN 内网隧道、公网走代理），也可以直接查指定前缀：`Get-NetRoute -DestinationPrefix '10.0.0.0/8'`。

另外提醒：**路由只决定走哪块网卡到下一跳，过 VPN/代理隧道之后**的内部封装由对应客户端处理，内网 IP 网段（如 `192.168.x.x`、`10.x.x.x`）通常会被系统下发「更长的前缀匹配路由」（例如 `192.168.1.0/24` 直连本地 WLAN），它们比默认路由 `0.0.0.0/0` 更具体（前缀长度 24 > 0），所以局域网互访不会因为默认路由被代理接管而走弯路。这也是「最长前缀匹配优先于权重数值」的经典应用。
