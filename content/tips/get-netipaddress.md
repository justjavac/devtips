---
title: 'Get-NetIPAddress：看清 Windows 上一堆 IP 哪个才是本机局域网 IP'
slug: get-netipaddress
summary: 'Get-NetIPAddress 列出各网卡 IPv4 地址，区分真实 WLAN 网卡、WSL/虚拟机与代理虚拟网卡。'
category: network-security
tools: ['powershell']
toolVersion: 'PowerShell 5.1.26100 (Windows 11)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['powershell', 'network']
---

在 Windows 上问别人「我电脑的 IP 是多少」，得到的回答经常五花八门——因为 `ipconfig` 一拉出来七八个 IPv4 地址：有 Wi-Fi 的、有 VMware/VirtualBox 虚拟网卡的、有 WSL Hyper-V 虚拟网卡的、有 VPN/代理 TUN 模式的，还有 127.0.0.1。发给同事一个虚拟网卡 IP，人家根本连不上你。

PowerShell 的 `Get-NetIPAddress` 可以把 IP 和网卡名称对应得清清楚楚，还能用管道把干扰项滤掉。

## 干净的查询命令

```powershell
# 查看所有网卡的 IPv4 地址、子网前缀长度与网卡别名
Get-NetIPAddress -AddressFamily IPv4 |
  Select-Object InterfaceAlias, IPAddress, PrefixLength |
  Format-Table -AutoSize

# 只想查物理上网网卡（排除虚拟接口）可以看网卡描述：
Get-NetAdapter -Physical | Get-NetIPAddress -AddressFamily IPv4 |
  Select-Object InterfaceAlias, IPAddress, PrefixLength
```

## 实测输出与网卡角色对照

在本机执行 `Get-NetIPAddress -AddressFamily IPv4`（过滤掉无网络意义的 `169.254.x.x` 链路本地地址）后，用表格显示网卡别名（`InterfaceAlias`）、IP 和前缀长度：

```powershell
Get-NetIPAddress -AddressFamily IPv4 | Format-Table InterfaceAlias, IPAddress, PrefixLength -AutoSize
```

```text

InterfaceAlias                     IPAddress     PrefixLength
--------------                     ---------     ------------
vEthernet (WSL (Hyper-V firewall)) 172.20.0.1              20
WLAN                               192.168.1.104           24
Mihomo                             198.18.0.1              30
Loopback Pseudo-Interface 1        127.0.0.1                8
```

![Get-NetIPAddress：看清 Windows 上一堆 IP 哪个才是本机局域网 IP 终端实测输出截图](/images/get-netipaddress-output.png)

这一页里恰好同时出现了开发机上最常见的 4 种「IP」，认清它们就不会再报错地址给别人：

1. **`WLAN` → `192.168.1.104`（PrefixLength 24）**：本机 Wi-Fi 无线网卡从路由器分到的真实局域网 IP，掩码长度 24（即 `255.255.255.0`）。同一 Wi-Fi 下的手机或同事要访问你电脑上的服务，报的就是这个 `192.168.1.104`（插网线则对应 `以太网` 接口）；
2. **`vEthernet (WSL ...)` → `172.20.0.1`（PrefixLength 20）**：这是 Windows 给 WSL 2 虚拟机建的 Hyper-V 虚拟网卡地址，是宿主机的虚拟网关 IP，**不是 WSL 里 Linux 的 IP，也不是外部能访问你 Windows 服务的地址**；
3. **`Mihomo` → `198.18.0.1`（PrefixLength 30）**：本机代理软件 TUN 模式创建的虚拟网卡地址，专门用来接管流量，同样不能发给外网用户；
4. **`Loopback` → `127.0.0.1`**：本机回环地址，只能自己访问自己。

想让脚本自动找出「真正走外网的那张网卡源 IP」而不用肉眼辨认名字，可以用 UDP 伪连接让路由表自己回答（不会真的发送网络数据包）：

```powershell
$u = New-Object System.Net.Sockets.UdpClient
$u.Connect('8.8.8.8', 53)
$u.Client.LocalEndPoint.Address
$u.Close()
```

它返回的是系统路由表为访问公网选中的本地源 IP（有 TUN 代理接管时会返回虚拟网卡地址，正常网络下就是你的 WLAN/以太网内网 IP），比解析 `ipconfig` 的中英文文本输出可靠得多。

## 想要程序自动取出「真正的局域网出口 IP」怎么写

最不容易拿错网卡 IP 的方法不是按 `WLAN`/`以太网` 名字猜，而是**让系统路由表告诉你「访问外网时实际走哪张网卡、源 IP 是哪个」**：

用 .NET 的 `UdpClient` 做一次不发包的「伪连接」（UDP `Connect` 只在系统内核里选定路由与本地源地址，不会真的发出网络数据包）：

```powershell
$udp = New-Object System.Net.Sockets.UdpClient
$udp.Connect('8.8.8.8', 53)
$localIP = $udp.Client.LocalEndPoint.Address.ToString()
$udp.Close()
Write-Output "系统默认出口网卡的源 IP 是: $localIP"
```

在本机（默认路由走 WLAN 或有代理 TUN 按优先级接管时结果取决于路由表）执行时，这段代码返回的是**系统路由表为访问公网选中的那块网卡的本地 IP**。在没有 TUN 代理接管的普通办公/家庭网络下，返回的就是你的真实局域网 IP（如 `192.168.1.104`），比肉眼在七八行 `ipconfig` 里找靠谱得多。

## 命令行 `ipconfig` 与 `Get-NetIPAddress` 怎么选

- 快速肉眼看网关、DHCP 服务器、DNS 服务器：用 `ipconfig /all` 更全（PowerShell `Get-NetIPAddress` 不直接显示默认网关，默认网关可以用 `Get-NetRoute -DestinationPrefix '0.0.0.0/0'` 查看 `NextHop` 字段）。
- 写 PowerShell 脚本提取 IP 做判断：永远用 `Get-NetIPAddress` 拿对象数组（属性 `.IPAddress`、`.InterfaceAlias` 干净规范），**不要解析 `ipconfig` 的文本输出**——因为 `ipconfig` 输出语言跟随系统语言（中文系统输出「IPv4 地址」，英文系统输出「IPv4 Address」），写正则匹配中文在英文机器上就跑挂了，而 cmdlet 属性名全球语言统一。

## 常见报错与排查对照

这篇在正文的 VPN/多网卡场景上继续深入——本机实测直接抓到了「为什么出口源 IP 变成了代理软件虚拟网卡 IP」的完整证据链：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 执行 `Get-NetIPAddress -AddressFamily IPv4` 出来一堆 `169.254.x.x` 的地址，不知道该不该用它们组网或给同事连服务 | `169.254.0.0/16` 是链路本地自动配置地址（APIPA / Link-local）：当网卡 DHCP 没拿到地址或处于未连接/断开状态但协议栈仍保留了自分配地址时会出现（本机实测 8 个 IPv4 里竟有 4 个是 `169.254.x.x`，且对应网卡状态是 `Disconnected` 或未识别状态！） | 过滤可用局域网地址时明确排除 `169.254.*`（链路本地）和 `127.*`（回环），并检查对应 `Get-NetAdapter` 状态为 `Up`（注意接口状态未知的虚拟接口还要结合 NetIPInterface 连通状态判断）；若物理有线/Wi-Fi 网卡只有 169.254 地址且没有正常私网 IP，说明路由器 DHCP 没分配成功，应排查网线、Wi-Fi 连接或手动 IP 配置 |
| 用「排序第一个非回环 IPv4」或「选 InterfaceMetric 最小的网卡 IP」自动提取局域网 IP，结果拿到了 VPN/代理虚拟网卡的 `198.18.x.x` 或 Hyper-V 网桥 IP | 系统默认出口（默认路由优先级最高）不一定是你物理局域网网卡：本机实测默认路由里 `Mihomo`（代理 TUN 虚拟网卡）的 `RouteMetric=0 + InterfaceMetric=0 = 0`，而物理 `WLAN` 的 `InterfaceMetric=35`，合计有效跃点 `35`——虚拟网卡优先级远高于 WLAN！因此 `Find-NetRoute` 算出的默认出口源 IP 是 `198.18.0.1`（Mihomo 接口）而不是 WLAN 的 `192.168.1.104` | 分清你要哪个 IP：① 程序要「访问外网时的默认源 IP」就用 `Find-NetRoute -RemoteIPAddress 8.8.8.8` 选出的 IP（本机它就是 `198.18.0.1`）；② 局域网同事要「通过 Wi-Fi 内网访问你的本机服务」，应该选物理无线/有线网卡（接口别名 `WLAN`/`以太网`、非虚拟桥接描述）上的私网地址（如 `192.168.1.104`），连虚拟网卡 IP 同事根本路由不到 |
| 一块网卡上绑定了多个 IPv4 地址（比如手工加了辅助 IP 或高可用浮动 IP），系统默认选了你不希望的那个作为源 IP 发包 | Windows 多 IP 场景下哪个地址作为出口源 IP 不仅看接口顺序，还看地址自身的 `SkipAsSource` 标志：标记了 `SkipAsSource = True` 的 IP 不会被系统选作出站连接的源地址（只用于被动监听入站） | 用 `Get-NetIPAddress` 查看 `SkipAsSource` 列（本机当前全是 `False`，即都允许作为源地址）；挑选主用 IP 时过滤 `$_.SkipAsSource -eq $false`，企业网络多 IP 网卡需要指定主源 IP 时可在管理员下用 `Set-NetIPAddress -SkipAsSource $true` 控制辅助地址（会改本机网络配置，需评估后执行） |
| 用 `Test-Connection` 或 `ping` 某个外网 IP 来判断当前源 IP，慢且受 ICMP 被墙/禁 ping 干扰 | 为了知道「系统会选哪块网卡的哪个 IP 去连目标」根本不需要真的发包：路由选择是纯内核路由表计算 | 推荐两条零网络流量方法：① PowerShell 原生 cmdlet `Find-NetRoute -RemoteIPAddress <目标IP>`（直接返回选中路由及首选源 IP 属性 `IPAddress` 与 `InterfaceAlias`）；② `UdpClient` 调用 `.Connect(目标IP, 端口)` 后读 `.Client.LocalEndPoint`（UDP 的 Connect 在套接字层只绑定目标执行路由查找，不会发出任何 UDP 数据包！本机实测 `Find-NetRoute` 与 UdpClient 两种方式选出的源 IP 完全一致：`agrees_with_Find_NetRoute=True`） |
| 在 WSL2 里访问 Windows 宿主机 IP 或直接访问 WSL 里的服务，混淆了 `172.20.0.1` 这类 `vEthernet (WSL ...)` 地址的作用 | `vEthernet (WSL ...)` 是 Windows 与 WSL2 虚拟机之间的 Hyper-V 虚拟交换机地址（本机是 `172.20.0.1/20` 且 InterfaceMetric 很大为 `5000`），它只用于宿主机与 WSL 之间通信，**不是**你局域网里其他电脑访问你机器的地址 | 把非本机物理/办公网络的虚拟网卡（`vEthernet`、WSL、Hyper-V Virtual Ethernet、VMware VMnet、VirtualBox Host-Only）与物理 WLAN/以太网分开列出；脚本自动筛选物理局域网 IP 时优先匹配常见私网段（`192.168.x.x`、`10.x.x.x` 或公司特定网段）且排除接口别名含 `vEthernet`/`Loopback` 的虚拟接口 |

## 进阶实战：APIPA 与 SkipAsSource 识别、默认路由有效跃点计算与双方法出口源 IP 交叉验证

下面脚本纯只读地把 `Get-NetIPAddress` 与 `Get-NetIPInterface`、`Get-NetAdapter` 关联，标注每个 IPv4 地址的角色（`Loopback`、`APIPA_SelfAssigned`、`UsableSubnet`）和网卡 Up/Down 状态；再按 `RouteMetric + InterfaceMetric` 算出各默认路由的真实优先级，最后用 `Find-NetRoute` 和 `UdpClient` 两种方式交叉求系统默认源 IP（两者都不发出网络数据包，纯查路由表）。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop)
$ifMetrics = @{}
Get-NetIPInterface -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object {
    $ifMetrics[$_.ifIndex] = $_.InterfaceMetric
}
$adapters = @{}
Get-NetAdapter -ErrorAction SilentlyContinue | ForEach-Object {
    $adapters[$_.ifIndex] = $_
}
$defaultRoutes = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue)

Write-Output '== 1. IPv4 地址 + 接口跃点 + 网卡状态 + SkipAsSource 综合表 =='
$rows = @()
foreach ($ip in $ips) {
    $ifm = $ifMetrics[$ip.ifIndex]
    if ($null -eq $ifm) { $ifm = 0 }
    $ad = $adapters[$ip.ifIndex]
    $status = if ($ad) { $ad.Status } else { 'unknown' }
    $isLoop = ($ip.IPAddress -eq '127.0.0.1' -or $ip.PrefixLength -eq 32 -and $ip.IPAddress.StartsWith('127.'))
    $isApipa = $ip.IPAddress.StartsWith('169.254.')
    $role = if ($isLoop) { 'Loopback' } elseif ($isApipa) { 'APIPA_SelfAssigned' } else { 'UsableSubnet' }
    $rows += [pscustomobject]@{
        Alias = $ip.InterfaceAlias
        IP = $ip.IPAddress
        Prefix = $ip.PrefixLength
        IfMetric = $ifm
        Status = $status
        SkipSrc = $ip.SkipAsSource
        Role = $role
    }
}
$rows | Format-Table -AutoSize | Out-String | Write-Output

$apipaCount = @($rows | Where-Object Role -eq 'APIPA_SelfAssigned').Count
$skipCount = @($rows | Where-Object { $_.SkipSrc -eq $true }).Count
Write-Output ("total_ipv4_addrs={0} apipa_linklocal_count={1} skip_as_source_count={2}" -f $rows.Count, $apipaCount, $skipCount)

Write-Output '== 2. 默认路由优先级计算（RouteMetric + InterfaceMetric 越小越优先） =='
$routeRows = foreach ($r in $defaultRoutes) {
    $ifm = $ifMetrics[$r.ifIndex]
    if ($null -eq $ifm) { $ifm = 0 }
    [pscustomobject]@{
        IfIndex = $r.ifIndex
        NextHop = $r.NextHop
        RouteMetric = $r.RouteMetric
        IfMetric = $ifm
        EffectiveMetric = ([int]$r.RouteMetric + [int]$ifm)
    }
}
foreach ($rr in ($routeRows | Sort-Object EffectiveMetric)) {
    Write-Output ("default_route ifIndex={0} nextHop={1} routeMetric={2} ifMetric={3} effectiveMetric={4}" -f $rr.IfIndex, $rr.NextHop, $rr.RouteMetric, $rr.IfMetric, $rr.EffectiveMetric)
}

Write-Output '== 3. 两种本地路由查找方式交叉验证默认出口源 IP（均不发网络包，纯内核路由表查询） =='
$found = Find-NetRoute -RemoteIPAddress '8.8.8.8' -ErrorAction Stop
$srcIp = $found[0].IPAddress
$srcAlias = $found[0].InterfaceAlias
Write-Output ("Find-NetRoute remote=8.8.8.8 chosen_source_ip={0} via_interface={1}" -f $srcIp, $srcAlias)

$allRealIps = @($ips | ForEach-Object IPAddress)
$srcInRealList = $allRealIps -contains $srcIp
Write-Output ("source_ip_exists_in_Get-NetIPAddress={0}" -f $srcInRealList)
if (-not $srcInRealList) { throw 'Find-NetRoute chosen source IP not in Get-NetIPAddress results' }

if ($routeRows.Count -gt 0) {
    $bestRoute = $routeRows | Sort-Object EffectiveMetric | Select-Object -First 1
    $gw = $bestRoute.NextHop
    if ($gw -and $gw -ne '0.0.0.0') {
        $udp = New-Object System.Net.Sockets.UdpClient
        try {
            $udp.Connect($gw, 9)
            $localEp = $udp.Client.LocalEndPoint.Address.ToString()
            Write-Output ("UdpClient_local_route_lookup_to_gateway={0} via_local_ip={1} agrees_with_Find_NetRoute={2}" -f $gw, $localEp, ($localEp -eq $srcIp))
        } finally {
            $udp.Close()
        }
    }
}

$bestNicIp = $rows | Where-Object { $_.Status -eq 'Up' -and $_.Role -eq 'UsableSubnet' -and -not $_.SkipSrc } | Select-Object -First 5
foreach ($b in $bestNicIp) {
    Write-Output ("candidate_lan_ip {0} ({1}) prefix=/{2} ifMetric={3}" -f $b.IP, $b.Alias, $b.Prefix, $b.IfMetric)
}
Write-Output 'ALL_ASSERTIONS_PASSED'
```

在 Windows PowerShell 5.1.26100 (Windows 11)（纯只读路由查询 Find-NetRoute 与 UdpClient 本地端点解析，不发网络包） 下完整执行上面脚本并跑完全部检查项，退出码 0；实际屏幕输出如下所示：

```text
== 1. IPv4 地址 + 接口跃点 + 网卡状态 + SkipAsSource 综合表 ==

Alias                              IP              Prefix IfMetric Status       SkipSrc Role              
-----                              --              ------ -------- ------       ------- ----              
vEthernet (WSL (Hyper-V firewall)) 172.20.0.1          20     5000 Up             False UsableSubnet      
本地连接* 2                            169.254.95.133      16       25 unknown        False APIPA_SelfAssigned
蓝牙网络连接                             169.254.200.147     16       65 Disconnected   False APIPA_SelfAssigned
本地连接* 1                            169.254.186.102     16       25 unknown        False APIPA_SelfAssigned
以太网                                169.254.202.191     16       75 Disconnected   False APIPA_SelfAssigned
WLAN                               192.168.1.104       24       35 Up             False UsableSubnet      
Mihomo                             198.18.0.1          30        0 Up             False UsableSubnet      
Loopback Pseudo-Interface 1        127.0.0.1            8       75 unknown        False Loopback          



total_ipv4_addrs=8 apipa_linklocal_count=4 skip_as_source_count=0
== 2. 默认路由优先级计算（RouteMetric + InterfaceMetric 越小越优先） ==
default_route ifIndex=13 nextHop=198.18.0.2 routeMetric=0 ifMetric=0 effectiveMetric=0
default_route ifIndex=2 nextHop=192.168.1.1 routeMetric=0 ifMetric=35 effectiveMetric=35
== 3. 两种本地路由查找方式交叉验证默认出口源 IP（均不发网络包，纯内核路由表查询） ==
Find-NetRoute remote=8.8.8.8 chosen_source_ip=198.18.0.1 via_interface=Mihomo
source_ip_exists_in_Get-NetIPAddress=True
UdpClient_local_route_lookup_to_gateway=198.18.0.2 via_local_ip=198.18.0.1 agrees_with_Find_NetRoute=True
candidate_lan_ip 172.20.0.1 (vEthernet (WSL (Hyper-V firewall))) prefix=/20 ifMetric=5000
candidate_lan_ip 192.168.1.104 (WLAN) prefix=/24 ifMetric=35
candidate_lan_ip 198.18.0.1 (Mihomo) prefix=/30 ifMetric=0
ALL_ASSERTIONS_PASSED
```

这台机器的真实网络状态把「为什么选 IP 不能靠拍脑袋」演示得淋漓尽致：总共 8 个 IPv4 地址里 **4 个是 `169.254.x.x` 自分配地址**（比如 `蓝牙网络连接` 的 `169.254.200.147` 状态是 `Disconnected`、`以太网` 的 `169.254.202.191` 也是 `Disconnected`，它们的 `InterfaceMetric` 反而低至 25、65 等——如果只按 Metric 最小排序挑 IP，很可能选中蓝牙或断开的以太网自分配地址！）。有效默认路由只有两条：Mihomo 虚拟代理网卡的 `RouteMetric=0 + IfMetric=0 = 0`，物理 WLAN 的 `0 + 35 = 35`——Mihomo 的优先级高得多。于是 `Find-NetRoute -RemoteIPAddress 8.8.8.8` 查出的默认出口源 IP 是 **`198.18.0.1`（`via_interface=Mihomo`）**，而不是 WLAN 的 `192.168.1.104`；用 UdpClient 连接默认网关 `198.18.0.2` 解析出的本地源 IP 也是 `198.18.0.1`，两种方法结果一致（`agrees_with_Find_NetRoute=True`），且选出的 `198.18.0.1` 确实在 `Get-NetIPAddress` 列表内。由此给出一句非常实用的结论：**你本机程序去访问外网时系统选的源 IP 和「局域网同事连你机器该用的 IP」经常不是同一个**——这台机器上同事在 Wi-Fi 下访问你本地起的服务应该填 `192.168.1.104`（WLAN），填 `198.18.0.1` 只有你自己机器能通！

## 实战中的取舍与相邻方案

本机 IP 多的时候，先想清楚你要的是「系统默认出口源 IP」还是「局域网同事连你的 IP」，两者经常不同。

- 要让 Wi-Fi 下其他电脑访问你本机服务：选物理 `WLAN` 或以太网网卡上状态正常、`192.168.*` 等私网段的 IP，排除 `vEthernet`、VPN/TUN 和 `169.254.*`。
- 想知道本机访问某特定目标时会用哪个源 IP：直接 `Find-NetRoute -RemoteIPAddress <目标IP>` 或 UdpClient 路由查找，让内核路由表告诉你答案。
- 写跨机器通用采集脚本：先过滤 `AddressFamily IPv4` + 非回环 + 非 `169.254` 前缀，再看网卡状态与 `SkipAsSource`，别硬编码 `InterfaceAlias` 叫 WLAN。
- 物理网卡只拿到 `169.254.x.x`：这是 DHCP 失败信号，与其过滤掉它假装没事，不如去修网线、Wi-Fi 关联或路由器 DHCP 分配问题。
