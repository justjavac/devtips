---
title: 'Get-NetIPConfiguration：一条命令看全 IP、默认网关与 DNS 服务器'
slug: get-netipconfiguration-dns
summary: 'PowerShell 原生结构化查看指定网卡的 IP、网关和 DNS，比解析 ipconfig 文本稳。'
category: network-security
tools: ['powershell']
toolVersion: 'PowerShell 5.1 / 7.7.1 (Windows)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
updatedAt: 2026-12-23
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

## 常见报错与排查对照

`Get-NetIPConfiguration` 返回的是嵌套 CIM 对象集合而不是扁平字符串，写进自动化脚本时最容易在「空网关、多 IP、断开网卡残留的 DNS」这三处踩坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 脚本里直接写 `$c.IPv4DefaultGateway.NextHop` 或 `$c.DNSServer.ServerAddresses` 在部分网卡上取不到值或报错 | `IPv4DefaultGateway` 只有在该网卡配置了默认路由时才非空（本机 5 个网络配置里只有 `2` 个有默认网关，另外 `3` 个 `IPv4DefaultGateway` 为空！）；同样 `IPv4Address` 和 `ServerAddresses` 可能是单对象也可能是数组 | 统一用数组安全展开：网关写 `if ($c.IPv4DefaultGateway) { @($c.IPv4DefaultGateway.NextHop) -join ',' }`，IP 写 `@($c.IPv4Address.IPAddress) -join ','`（用 `@(...)` 包住后无论 0/1/多个结果都能安全取 `.Count` 或拼接） |
| `Get-DnsClientServerAddress` 列出了某块网卡的 DNS 服务器，但系统实际解析域名根本不用它，以为设置没生效 | 两件事会导致配了不生效：① 该网卡本身处于 `Disconnected`（未连接）状态——本机实测 `以太网` 仍是 `Disconnected` 但配置里仍挂着 DNS `150.204.1.2`，网卡断开时这套 DNS 自然不会被优先选用；② 多个活动接口都有 DNS 时 Windows 10/11 默认按接口跃点（InterfaceMetric）与绑定顺序选择优先 DNS，而不是所有网卡 DNS 轮询 | 排障时把「配了什么 DNS」和「网卡当前是否连接 + 跃点优先级」放在一起看：优先检查 `ConnectionState = Connected` 且 `InterfaceMetric` 较小（数值越小越优先）的那块网卡的 DNS 列表 |
| CIM 对象里某块网卡的 `InterfaceMetric` 读出来是空（$null），脚本算跃点排序时结果错乱 | 本机实测 `Mihomo` 虚拟网卡的 IPv4 `InterfaceMetric` 属性是**空值**（不是数字 0 也不是字符串 '0'）：如果脚本把 `$null` 兜底成 9999 当默认值，会把「未显式设置（Windows 按 0 参与默认路由计算）」误判成「跃点最差 9999」排到最末位！ | 读取 InterfaceMetric 先区分空值与非空：非空显式值用 `[int]` 转换；为空（未显式设置）时按 Windows 路由计算惯例按 `0` 参与排序计算（可单独打印 `<空值按0计>` 标记避免误读） |
| `Resolve-DnsName` 解析域名拿到了 `198.18.x.x` 的地址，以为是内网服务器 IP 或解析错了 | 本机 DNS 配置里 `Mihomo` 网卡的 DNS 服务器就是 `198.18.0.2`（代理 TUN 网关），返回 `198.18.x.x` 属于代理 Fake-IP 映射地址，流量会被本地 TUN 接管再代理解析真实 IP——用 `Get-DnsClientCache` 或直接 ping 它判断延迟会失真 | 要对比真实公网解析结果与本地 TUN 假 IP 的差异：一条走系统默认解析（看是否 `198.18.*`），另一条对支持直连的公网 IP 用 TCP/HTTPS 实测端口连通性；排查纯内网 DNS 问题时可暂时断开代理 TUN 再对比 |
| `Get-DnsClientCache` 查出来条数是 `0`，以为 DNS 客户端坏了或没在工作 | DNS 缓存条目数受缓存时长、近期查询与系统清理策略影响：刚清理过缓存或当前空闲时条数为 0 完全正常（本机实测查询瞬间缓存条目为 `0`，但紧接着 `Resolve-DnsName localhost` 正常解析出 `127.0.0.1`） | 判断 DNS 功能是否正常应直接发起一次解析测试（如 `Resolve-DnsName localhost` 纯本地测试，或 `Resolve-DnsName <你的内网域名>`），不要用缓存条目数量是否大于 0 作为健康检查指标 |

## 进阶实战：按接口跃点梳理 DNS 优先级、空网关安全解引用与缓存/全局后缀状态联动检查

下面脚本把 `Get-NetIPConfiguration`、`Get-DnsClientServerAddress`、`Get-NetIPInterface` 和 `Get-NetAdapter` 关联起来：按处理空值后的接口跃点对 DNS 来源排序，同时打印连接状态和 DNS 服务器个数；再用空值保护方式统计有/无默认网关的接口数，并用 `Resolve-DnsName localhost`（纯本地不发外部 DNS 包）实测解析链路可用性。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$configs = @(Get-NetIPConfiguration)
$dnsV4 = @(Get-DnsClientServerAddress -AddressFamily IPv4 -ErrorAction Stop | Where-Object { @($_.ServerAddresses).Count -gt 0 })
$ifInfo = @{}
Get-NetIPInterface -ErrorAction SilentlyContinue | ForEach-Object { $ifInfo[$_.InterfaceAlias] = $_ }
$adapters = @{}
Get-NetAdapter -ErrorAction SilentlyContinue | ForEach-Object { $adapters[$_.ifIndex] = $_ }

Write-Output ("netipconfiguration_interfaces={0} dns_ipv4_configured_interfaces={1}" -f $configs.Count, $dnsV4.Count)

Write-Output '-- DNS server sources ordered by interface metric (lower metric = preferred candidate order) --'
$dnsRows = @()
foreach ($d in $dnsV4) {
    $ifm = $ifInfo[$d.InterfaceAlias]
    $rawM = if ($null -ne $ifm) { $ifm.InterfaceMetric } else { $null }
    $hasExplicitMetric = ($null -ne $rawM -and "$rawM" -ne '')
    $metricForSort = if ($hasExplicitMetric) { [int]$rawM } else { 0 }
    $metricDisplay = if ($hasExplicitMetric) { [string]$rawM } else { '<空值按0计>' }
    $state = if ($null -ne $ifm) { [string]$ifm.ConnectionState } else { 'Unknown' }
    $dnsRows += [pscustomobject]@{
        MetricForSort = $metricForSort
        MetricDisplay = $metricDisplay
        Alias = $d.InterfaceAlias
        State = $state
        Servers = (@($d.ServerAddresses) -join ', ')
        Count = @($d.ServerAddresses).Count
    }
}
foreach ($r in ($dnsRows | Sort-Object MetricForSort)) {
    Write-Output ("dns_source alias=[{0}] ifMetric={1} state={2} count={3} servers=[{4}]" -f $r.Alias, $r.MetricDisplay, $r.State, $r.Count, $r.Servers)
}

# 检查 Get-NetIPConfiguration 返回对象里 IPv4DefaultGateway 可能为 $null 的安全解引用
$safeSummary = @($configs | ForEach-Object {
    $gw = if ($null -ne $_.IPv4DefaultGateway) { @($_.IPv4DefaultGateway.NextHop)[0] } else { '<none>' }
    $ipList = if ($null -ne $_.IPv4Address) { @($_.IPv4Address.IPAddress) -join ',' } else { '<none>' }
    [pscustomobject]@{ Alias = $_.InterfaceAlias; HasGW = ($gw -ne '<none>'); IPCount = @($ipList -split ',').Count }
})
Write-Output ("configs_with_default_gateway={0} configs_without_gateway={1}" -f @($safeSummary | Where-Object HasGW).Count, @($safeSummary | Where-Object { -not $_.HasGW }).Count)

# 纯本地离线 DNS 名称解析验证（localhost 不走外部网络）
$localhostA = @(Resolve-DnsName -Name 'localhost' -Type A -ErrorAction Stop)
$loIps = @($localhostA | Where-Object { $_.IPAddress } | ForEach-Object IPAddress)
Write-Output ("Resolve-DnsName_localhost_A_ips=[{0}]" -f ($loIps -join ', '))
if (-not ($loIps -contains '127.0.0.1')) { throw 'localhost A did not resolve to 127.0.0.1' }

$cache = @(Get-DnsClientCache -ErrorAction SilentlyContinue)
$cacheByType = $cache | Group-Object Type | Sort-Object Name | ForEach-Object { "{0}:{1}" -f $_.Name, $_.Count }
Write-Output ("dns_client_cache_entries={0} by_type=[{1}]" -f $cache.Count, ($cacheByType -join ', '))

$globalDns = Get-DnsClientGlobalSetting
Write-Output ("dns_global_suffix_search_list=[{0}] use_suffix_list={1}" -f (@($globalDns.SuffixSearchList) -join ','), $globalDns.UseSuffixSearchList)

if ($dnsRows.Count -lt 1) { throw 'expected at least one DNS-configured interface on this machine' }
Write-Output 'ALL_ASSERTIONS_PASSED'
```

沙盒实测结果如下：运行环境为 PowerShell 7.7.1 (Windows 11)（全程只读查询 Get-NetIPConfiguration / Get-DnsClient* / Resolve-DnsName），脚本完整执行后退出码为 0，输出文本未做内容改动：

```text
netipconfiguration_interfaces=5 dns_ipv4_configured_interfaces=3
-- DNS server sources ordered by interface metric (lower metric = preferred candidate order) --
dns_source alias=[Mihomo] ifMetric=<空值按0计> state=Connected count=1 servers=[198.18.0.2]
dns_source alias=[WLAN] ifMetric=35 state=Connected count=2 servers=[119.29.29.29, 182.254.116.116]
dns_source alias=[以太网] ifMetric=75 state=Disconnected count=1 servers=[150.204.1.2]
configs_with_default_gateway=2 configs_without_gateway=3
Resolve-DnsName_localhost_A_ips=[127.0.0.1]
dns_client_cache_entries=0 by_type=[]
dns_global_suffix_search_list=[] use_suffix_list=False
ALL_ASSERTIONS_PASSED
```

本机真实结果把几个抽象概念落到了具体数字上：`Get-NetIPConfiguration` 返回 `5` 个接口配置，其中配置了 IPv4 DNS 的有 `3` 个，但有默认网关的只有 `2` 个（`configs_with_default_gateway=2 configs_without_gateway=3`——所以遍历所有接口时直接裸取 `.NextHop` 会在没有网关的内网网卡上拿到空值！）。DNS 来源排序里排第一的是 `Mihomo`（`ifMetric=<空值按0计>`，`state=Connected`，DNS 服务器是 `198.18.0.2`），第二是物理 `WLAN`（`ifMetric=35`，DNS 是 `119.29.29.29, 182.254.116.116`），第三 `以太网` 虽然配了 `150.204.1.2` 但状态是 `Disconnected`（断开状态，排在后面不会被活动连接选用）。这解释了为什么本机默认解析常常拿到 `198.18.x.x` 假 IP：DNS 请求首先发给了优先级最高的代理 TUN 网关 `198.18.0.2`！最后用纯本地查询验证 `Resolve-DnsName localhost -Type A` 精确解析出 `[127.0.0.1]`，而 DNS 缓存计数当时为 `0`、后缀搜索列表 `UseSuffixSearchList=False`——证明「缓存为 0」与「解析功能正常」完全不冲突。

## 实战取舍：什么时候用这个方法，什么时候换

`Get-NetIPConfiguration` 适合看单接口综合概况，批量脚本处理时记得它的嵌套对象在空网关和多 IP 时的形状变化。

- 交互式快速看一眼某块网卡的 IP、网关、DNS：`Get-NetIPConfiguration -InterfaceAlias WLAN` 一条就够，省去分别敲三条命令再脑内对齐。
- 只要纯 DNS 服务器列表批量配置审计：直接用更轻量的 `Get-DnsClientServerAddress -AddressFamily IPv4` 并按 `ServerAddresses.Count` 过滤，返回结构更扁平。
- 写监控脚本批量遍历所有接口：对 `.IPv4Address`、`.IPv4DefaultGateway`、`.DNSServer` 全部做空值判断并用 `@(...)` 包成数组再取属性，避免无网关接口报错。
- 想测「当前实际生效的域名解析结果」而不只是看配置：用 `Resolve-DnsName` 实测一个域名；配了 DNS 服务器不代表它现在可达或被路由选用。
