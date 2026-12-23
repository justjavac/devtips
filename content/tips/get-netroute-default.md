---
title: 'Get-NetRoute 查默认路由：看懂本机流量实际走哪块网卡出去'
slug: get-netroute-default
summary: '用 Get-NetRoute 查 0.0.0.0/0 默认路由与 Metric，判断流量出口优先级。'
category: network-security
tools: ['powershell']
toolVersion: 'PowerShell 5.1 / 7.7.1 (Windows)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
updatedAt: 2026-12-23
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

## 常见报错与排查对照

看默认路由表最容易记混的是「Metric 什么时候管用、什么时候根本轮不到它说话」，以及 `Find-NetRoute` 的返回结构：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把两条路由的 RouteMetric 直接比大小判断优先级，忽略了 InterfaceMetric 或算反了方向 | Windows 路由决策计算总跃点（Effective Metric）= RouteMetric + InterfaceMetric，数值越小越优先（不是越大越优先！）；本机实测 Mihomo 与 WLAN 的 `RouteMetric` 都是 `0`，胜负完全取决于接口跃点（`0 + 0 = 0` 胜过 `0 + 35 = 35`） | 排序时必须用 `RouteMetric + InterfaceMetric` 之和升序排；另外读取 CIM 的 InterfaceMetric 遇到空白（未显式设置）时按 0 处理，不要 fallback 成 9999 颠倒顺序 |
| 给某接口把 Metric 调到了最小（甚至 0），但访问内网某台同网段机器时流量还是走直连网卡没走默认网关 | Windows 路由查找第一原则是**最长前缀匹配（Longest Prefix Match）**，其次才是跃点 Metric！本机实测：查网关 `192.168.1.1` 时选中前缀是 `192.168.1.0/24`（前缀长度 24，`is_default_route=False`），查 `198.18.0.2` 时命中 `198.18.0.0/30`（前缀长度 30），回环 `127.0.0.1` 命中 `127.0.0.1/32`——它们的前缀长度都比默认路由 `/0` 更具体，永远优先于 `0.0.0.0/0` | 排障先看「目标 IP 有没有更具体的直连/静态路由」再比 Metric：用 `Find-NetRoute -RemoteIPAddress <IP>` 查实际选中的 `DestinationPrefix`，若它是直连网段 `/24` 或 `/32` 路由，说明流量根本不走默认网关，改默认路由 Metric 对这条流量完全无效 |
| 执行 `Find-NetRoute -RemoteIPAddress <IP>` 后取 `[0]` 想拿路由的 `DestinationPrefix`，发现打印出来是空白 | 本机实测 `Find-NetRoute` 一次返回 **2 个不同类型的 CIM 对象**：第 1 个是 `MSFT_NetIPAddress`（选中的本机源 IP 地址对象，属性有 `IPAddress` 但没有 `DestinationPrefix`），第 2 个才是 `MSFT_NetRoute`（选中的路由对象，含 `DestinationPrefix`、`NextHop`、`InterfaceAlias`） | 不要靠死下标 `[0]`/`[1]` 猜类型，按属性过滤最稳：在 `$res` 上用 `Where-Object` 筛选带 `DestinationPrefix` 属性的对象拿路由前缀与 `NextHop`，筛选带 `IPAddress` 属性的对象拿源 IP |
| `Get-NetRoute` 列出来一堆 `DestinationPrefix` 重复的路由（比如同一个网段出现好几条），不知道哪条生效 | 同一个目的网段可以存在多条不同 NextHop、不同接口或不同策略存储（`Store`）的路由（比如活动策略库 `ActiveStore` 合并了静态路由与 DHCP 下发路由），另外 `Publish` 和路由状态 `State` 也会影响发布 | 查生效视图看 `Store`（本机实测默认路由 `Store` 为 `ActiveStore`）；判断是否重复看完整四要素 `DestinationPrefix + NextHop + InterfaceIndex + RouteMetric`，筛选正常路由看 `State -eq 'Alive'`（或不过滤已失效状态） |
| 用 `Get-NetRoute -DestinationPrefix '0.0.0.0/0'` 查不到 VPN 分流内网网段（如公司 `10.x.x.x` 网段）的路由，以为没走 VPN | 很多 VPN/企业内网不是只下发 `0.0.0.0/0` 默认路由，而是下发「分流路由（Split Tunneling）」——只把公司内网网段（如 `10.0.0.0/8`、`172.16.0.0/12`）指进 VPN 隧道，其余公网流量仍走本地默认路由！ | 同时查 `Get-NetRoute -AddressFamily IPv4` 全表过滤 `DestinationPrefix -like '10.*'` 或目标网段前缀，或者直接用 `Find-NetRoute -RemoteIPAddress <公司内网IP>` 看该内网 IP 实际命中的 `DestinationPrefix` 和 `InterfaceAlias` |

## 进阶实战：用 `Find-NetRoute` 实证最长前缀匹配压过默认路由，并分清它的双对象返回

脚本先从路由表自带的 `InterfaceMetric`（正确处理空值）算出默认路由总跃点排序；然后利用 `Find-NetRoute` 的纯本地路由表查询能力，对三类目标做对照：默认网关 IP（应该命中直连子网前缀）、回环 `127.0.0.1`（应该命中 `/32` 回环前缀）、外部测试网段 IP `203.0.113.77`（无特殊静态路由，应该命中 `0.0.0.0/0` 默认路由），并打印每个目标选中的前缀、接口和源 IP。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$defaultRoutes = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -AddressFamily IPv4 -ErrorAction Stop)
$ifMetricMap = @{}
Get-NetIPInterface -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object { $ifMetricMap[[string]$_.ifIndex] = [int]$_.InterfaceMetric }

Write-Output ("default_route_count={0}" -f $defaultRoutes.Count)
$metrics = foreach ($r in $defaultRoutes) {
    $im = if ($null -ne $r.InterfaceMetric -and "$($r.InterfaceMetric)" -ne "") { [int]$r.InterfaceMetric } else { 0 }
    [pscustomobject]@{
        Alias = $r.InterfaceAlias
        IfIndex = $r.ifIndex
        NextHop = $r.NextHop
        RouteMetric = $r.RouteMetric
        InterfaceMetric = $im
        TotalMetric = ([int]$r.RouteMetric + [int]$im)
        Store = $r.Store
    }
}
foreach ($m in ($metrics | Sort-Object TotalMetric)) {
    Write-Output ("default_route alias=[{0}] nexthop={1} routeM={2} ifM={3} sum={4} store={5}" -f $m.Alias, $m.NextHop, $m.RouteMetric, $m.InterfaceMetric, $m.TotalMetric, $m.Store)
}

# 最长前缀匹配优先于 Metric 验证：网关 IP 属于直连网段，必须命中直连子网路由而不是默认路由 0.0.0.0/0
$gwWithAlias = @()
foreach ($r in $defaultRoutes) {
    if ($r.NextHop -and $r.NextHop -ne '0.0.0.0') {
        $nicIps = @(Get-NetIPAddress -InterfaceIndex $r.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { -not $_.IPAddress.StartsWith('169.254.') })
        foreach ($ni in $nicIps) {
            $gwWithAlias += [pscustomobject]@{ Gw = $r.NextHop; NicIP = $ni.IPAddress; PrefixLen = $ni.PrefixLength; Alias = $r.InterfaceAlias }
        }
    }
}

Write-Output '-- Find-NetRoute longest-prefix-match checks (pure local route table lookup, no packets sent) --'
$checkedOnlink = 0
foreach ($g in $gwWithAlias) {
    $allRes = @(Find-NetRoute -RemoteIPAddress $g.Gw -ErrorAction Stop)
    $res = $allRes | Where-Object { $_.PSObject.Properties.Name -contains "DestinationPrefix" } | Select-Object -First 1
    $srcObj = $allRes | Where-Object { $_.PSObject.Properties.Name -contains "IPAddress" } | Select-Object -First 1
    $selPrefix = $res.DestinationPrefix
    $prefixLen = 0
    if ($selPrefix -match '/(\d+)$') { $prefixLen = [int]$matches[1] }
    $isDefault = ($selPrefix -eq '0.0.0.0/0')
    Write-Output ("target_gw={0} (nic_ip={1}/{2}) -> chosen_prefix={3} prefix_len={4} is_default_route={5} chosen_if=[{6}] src_ip_obj_type={7}" -f $g.Gw, $g.NicIP, $g.PrefixLen, $selPrefix, $prefixLen, $isDefault, $res.InterfaceAlias, $srcObj.CimClass.CimClassName)
    if (-not $isDefault -and $prefixLen -gt 0) { $checkedOnlink++ }
}

# 回环目标验证：访问 127.0.0.1 命中回环路由而非任何外部默认网关
$loAll = @(Find-NetRoute -RemoteIPAddress '127.0.0.1' -ErrorAction Stop)
$loRoute = $loAll | Where-Object { $_.PSObject.Properties.Name -contains "DestinationPrefix" } | Select-Object -First 1
$loSrc = $loAll | Where-Object { $_.PSObject.Properties.Name -contains "IPAddress" } | Select-Object -First 1
Write-Output ("loopback_target=127.0.0.1 chosen_prefix={0} chosen_interface=[{1}] source_ip={2}" -f $loRoute.DestinationPrefix, $loRoute.InterfaceAlias, $loSrc.IPAddress)

# 普通外部 IP 选择默认路由验证
$extAll = @(Find-NetRoute -RemoteIPAddress '203.0.113.77' -ErrorAction Stop)
$extRoute = $extAll | Where-Object { $_.PSObject.Properties.Name -contains "DestinationPrefix" } | Select-Object -First 1
$extSrc = $extAll | Where-Object { $_.PSObject.Properties.Name -contains "IPAddress" } | Select-Object -First 1
Write-Output ("documentation_testnet_ip=203.0.113.77 chosen_prefix={0} chosen_interface=[{1}] source_ip={2}" -f $extRoute.DestinationPrefix, $extRoute.InterfaceAlias, $extSrc.IPAddress)

if ($checkedOnlink -lt 1) { throw 'expected at least one gateway resolved via non-default on-link prefix route' }
if ($loSrc.IPAddress -ne '127.0.0.1' -or -not $extSrc.IPAddress) { throw 'route lookup invariants failed' }
Write-Output 'ALL_ASSERTIONS_PASSED'
```

为了确认上面代码可直接复现，在 Windows PowerShell 5.1.26100（Get-NetRoute 与 Find-NetRoute 只读查询，不发网络报文） 沙盒里完整跑了一次，退出码为 0，得到的输出是：

```text
default_route_count=2
default_route alias=[Mihomo] nexthop=198.18.0.2 routeM=0 ifM=0 sum=0 store=ActiveStore
default_route alias=[WLAN] nexthop=192.168.1.1 routeM=0 ifM=35 sum=35 store=ActiveStore
-- Find-NetRoute longest-prefix-match checks (pure local route table lookup, no packets sent) --
target_gw=198.18.0.2 (nic_ip=198.18.0.1/30) -> chosen_prefix=198.18.0.0/30 prefix_len=30 is_default_route=False chosen_if=[Mihomo] src_ip_obj_type=MSFT_NetIPAddress
target_gw=192.168.1.1 (nic_ip=192.168.1.104/24) -> chosen_prefix=192.168.1.0/24 prefix_len=24 is_default_route=False chosen_if=[WLAN] src_ip_obj_type=MSFT_NetIPAddress
loopback_target=127.0.0.1 chosen_prefix=127.0.0.1/32 chosen_interface=[Loopback Pseudo-Interface 1] source_ip=127.0.0.1
documentation_testnet_ip=203.0.113.77 chosen_prefix=0.0.0.0/0 chosen_interface=[Mihomo] source_ip=198.18.0.1
ALL_ASSERTIONS_PASSED
```

输出把「最长前缀匹配」证明得明明白白：查网关 `198.18.0.2` 命中的是 **`198.18.0.0/30`**（前缀长度 30，接口 `Mihomo`），查物理网关 `192.168.1.1` 命中的是 **`192.168.1.0/24`**（前缀长度 24，接口 `WLAN`），它们的 `is_default_route` 全为 `False`——即使这两条默认路由本身 Metric 已经是 `0`，同网段/直连路由照样靠更长前缀压过默认路由！而访问外部测试 IP `203.0.113.77` 时没有更具体的静态路由，就落回了 `chosen_prefix=0.0.0.0/0` 默认路由，选中接口是 `Mihomo`、源 IP 是 `198.18.0.1`。回环地址则精确命中 `127.0.0.1/32` 走 `Loopback Pseudo-Interface 1`。同时脚本里 `src_ip_obj_type=MSFT_NetIPAddress` 再次印证了 `Find-NetRoute` 返回对象数组里同时包含源地址 CIM 对象与路由 CIM 对象：用属性名过滤拿 `DestinationPrefix` 后每一步都非空有效。整个脚本不发送任何网络数据包（连 `203.0.113.77` 也只是本地查表，完全不会真的向公网发包）。

## 什么时候选它，什么时候换别的

路由优先级先看最长前缀匹配，再看 RouteMetric + InterfaceMetric 之和；`0.0.0.0/0` 只是最后兜底的那一层。

- 怀疑流量走错网卡：用 `Find-NetRoute -RemoteIPAddress <目标IP>` 直接看选中的 `DestinationPrefix` 与 `InterfaceAlias`，比盯着整张路由表推算准得多。
- 调整双网卡默认出口优先级（如有线优先于 Wi-Fi）：调 `InterfaceMetric` 比盲目加 `0.0.0.0/0` 静态路由更干净，改之前先记录原值以便回退。
- 公司内网 VPN 只接管特定内网网段：去查非 `0.0.0.0/0` 的路由前缀（如 `10.0.0.0/8`），默认路由没走 VPN 不代表内网分流没生效。
- 只想临时给某次请求指定出口测试：不改系统路由表，用 `ping -S 源IP` 或 curl `--interface` 绑定源地址做一次性验证，测完即走不留系统配置变更。
