---
title: 'arp -a：查看 IP 与 MAC 地址对应表，排查局域网异常'
slug: arp
summary: 'arp -a 只读查看本机 ARP 缓存表，看网关 MAC 与同一网关多 IP 异常（ARP 欺骗线索）。'
category: network-security
tools: []
toolVersion: 'Windows 11 内置 arp.exe'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['network', 'security']
---

在局域网里，两台设备要互相直接通信，光知道 IP 地址不够，还得知道对方的网卡物理地址（MAC 地址）——ARP（Address Resolution Protocol，地址解析协议）就干这个转换。Windows 的 `arp -a` 可以只读查看本机缓存下来的「IP → MAC」映射表。

## 基本命令

```powershell
# 查看本机所有接口的 ARP 缓存表
arp -a

# 只看某个特定 IP 对应的 MAC（过滤网关很常用）
arp -a | findstr "192.168.1.1"
```

查看 `arp -a` **完全是只读操作**，不会修改任何网络配置（当然，当你在局域网里主动 ping 一个 IP 时，会触发 ARP 请求导致缓存表新增/刷新对应条目，这是系统正常行为）。

## 实测输出与逐列解读

直接在终端运行 `arp -a`，输出按网卡接口分段列出本机最近通信过的邻居 IP、MAC（物理地址）和记录类型。下图是当次抓取的真实片段（Windows `arp` 原生输出为 GBK 编码，终端或脚本捕获时要按对应编码解码，否则中文列名会显示乱码）：

```bash
arp -a
```

```text
Interface: 192.168.1.104 --- 0x2
  Internet Address      Physical Address      Type
  192.168.1.1           8c-a6-df-bb-5e-68     dynamic   
  192.168.1.108         72-01-9f-a3-8e-2b     dynamic   
  192.168.1.255         ff-ff-ff-ff-ff-ff     static    
  224.0.0.2             01-00-5e-00-00-02     static    
  224.0.0.22            01-00-5e-00-00-16     static    
  224.0.0.251           01-00-5e-00-00-fb     static    
  224.0.0.252           01-00-5e-00-00-fc     static    
  239.192.152.143       01-00-5e-40-98-8f     static
```

![arp -a：查看 IP 与 MAC 地址对应表，排查局域网异常 终端实测输出截图](/images/arp-output.png)

按行对应这三列的含义：

| Internet 地址（IP） | 物理地址（MAC） | 类型 | 含义解读 |
|---|---|---|---|
| `192.168.1.1` | `8c-a6-df-bb-5e-68` | 动态 | **默认网关（路由器）** 的 MAC，是你访问外网时数据包真正发往的下一跳硬件地址 |
| `192.168.1.108` | `72-01-9f-a3-8e-2b` | 动态 | 同局域网内另一台最近有通信的设备（类型为「动态」说明是通过 ARP 协议自动学习到的） |
| `192.168.1.255` / `255.255.255.255` | `ff-ff-ff-ff-ff-ff` | 静态 | 子网/全网广播地址对应的广播 MAC，系统预置，正常现象 |
| `224.0.0.x` / `239.x.x.x` 段 | `01-00-5e-...` 开头 | 静态 | IPv4 组播地址按标准算法映射的组播 MAC（`01-00-5e` 前缀固定），不是病毒或异常 |

排障时最值得盯的是**网关 `192.168.1.1` 那一行**：如果你在好几台电脑上同时运行 `arp -a | findstr "192.168.1.1"`，正常网络里查到的 MAC 应该完全相同；假如某台电脑上网关 MAC 变成了另一台普通电脑的 MAC，或者频繁变动，就要警惕局域网内存在 ARP 欺骗（ARP 缓存投毒）。

注意跨网段地址不会出现在这里：查公网 IP（例如 `8.8.8.8`）时表里没有它，因为跨网段通信只把下一跳记成默认网关的 MAC。

## 什么时候用 `arp -a` 排查问题

1. **怀疑局域网内有 ARP 欺骗（ARP 劫持/网关冒充）**：
   - 正常小型家庭/办公网络里，**你的默认网关 `192.168.1.1` 的 MAC 应该和路由器的真实物理 MAC 一致，并且全局域网所有电脑查到网关的 MAC 都应该是同一个**；
   - 如果发现某台电脑 `arp -a` 里网关 `192.168.1.1` 的 MAC 竟然和**隔壁另一台普通电脑的 MAC** 一模一样，或者查表时网关 MAC 隔几秒变一次——这通常意味着局域网里有设备在发伪造 ARP 包做中间人攻击（或者某个软路由/多网桥接设备配置了 MAC 克隆/ARP 代理）。
2. **查看某台刚 ping 通的局域网设备 MAC**：先 `ping -n 1 192.168.1.108`，紧接着运行 `arp -a | findstr "192.168.1.108"`，就能查到它的 MAC，通过 MAC 前 3 字节（OUI 厂商标识，如 `8c-a6-df`）查询对应网卡/硬件厂商。注意某些隐私保护设备（如 iPhone/安卓手机默认开启「私有无线局域网地址」）会随机化 MAC 地址，查出来厂商字段是随机位属于正常隐私特性。

## 两个注意事项

- **跨网段 IP 不会出现在 ARP 表里**：ARP 只在**同一二层广播域（同一子网）**内直接工作。如果你查一个公网 IP（如 `8.8.8.8`），`arp -a` 里永远不会有它的条目——跨网段通信的下一跳 MAC 只会记成你的**默认网关**的 MAC。
- **不要随手乱用清空 ARP 缓存命令**：`arp -d` 清空缓存虽然一般能自动重建，但在网络本来就抖的时候清空会导致瞬间大量 ARP 广播重发现。日常排查用 `arp -a` 看一眼就够了，只有明确怀疑本机缓存了错误静态绑定 ARP 项时才针对性处理。

## 常见报错与排查对照

本机实测 ARP 表比大多数人预想的「干净局域网表」复杂得多（这次解析出 17 条里 14 条是广播/组播项，还有两个默认网关！），读表时先避开这些误读：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| arp -a 满屏都是 224.0.0.x 或 239.x.x.x、MAC 全是 01-00-5e-xx 或 ff-ff-ff-ff-ff-ff 的行，以为是 ARP 欺骗中毒了 | 224.0.0.0/4 是 IPv4 组播地址段、ff-ff-ff-ff-ff-ff 是广播 MAC、01-00-5e-... 是标准 IPv4 组播 MAC 映射——它们本来就是静态组播/广播映射条目（本机实测 17 条里 `static=14` 且这 14 条全部是广播/组播条目，真正的单播邻居只有 3 条 dynamic！） | 分析可疑 ARP 时先把广播地址（以 .255 结尾或 ff-ff-ff 开头）和组播段（224.x.x.x 起、01-00-5e 开头）过滤掉，只盯着单播 IP 和 `dynamic` 类型条目看 |
| 看到网关 IP（如 192.168.1.1）对应的 MAC 突然变了，或者有两个内网 IP 指向同一个 MAC，就断定被 ARP 欺骗攻击 | 网关设备重启换主板/换路由器、双机热备（VRRP/HSRP 虚拟 MAC 切换）、代理 ARP（Proxy ARP 路由器代答多个 IP）或虚拟机桥接网络都会造成 MAC 变化或一对多，不一定是攻击（本机实测当前单播表里 `same_mac_multiple_ips_groups=0`，无可疑共享 MAC） | 排查方法看「变化频率」和「跨网段异常」：固定观察 `arp -a` 里网关 IP 对应 MAC 是否几分钟内反复抖动切换；跨子网（不同接口段如 172.20.x.x 与 192.168.x.x）之间互访二层帧应由各自网关 MAC 收发，若本机同网段直连 IP 与网关共享同一异常 MAC 才需要重点结合 `Get-NetNeighbor` 与抓包核实 |
| 执行 arp -a 过滤网关 IP 查不到任何记录，但 ping 网关明明是通的（或者显示 `<not-in-arp-cache>`） | 本机存在 VPN/代理 TUN 虚拟网卡时，系统可能有多个默认网关：虚拟点对点接口（如本机实测的 198.18.0.2 Mihomo TUN 网关）走的是三层隧道转发**根本不需要二层 ARP 解析 MAC**，所以在 `arp -a` 里查不到它的条目！另外 ARP 缓存有老化时间，长时间无流量会自动老化清除 | 先分清接口类型：用 `Get-NetRoute -DestinationPrefix '0.0.0.0/0'` 看默认路由对应的 `InterfaceAlias`，物理网卡（WLAN/以太网）网关 IP 才应该出现在 ARP 表里（本机物理 WLAN 网关 192.168.1.1 正常对应 MAC 8c-a6-df-bb-5e-68） |
| 用 arp -a 经管道交给 findstr 过滤特定 IP，之后又想用脚本按列解析结果，发现列对齐空格宽度不固定或提示文字有区域差异 | arp.exe 不同 Windows 语言区域版本的提示行措辞不同，但条目行本身格式统一是「IPv4地址 + 空格 + 短横分隔MAC + 空格 + dynamic/static（或 动态/静态）」，用固定宽度按空格切列容易拿到空字符串 | 在 PowerShell 里用正则匹配条目行最稳：`^\s*(\d+\.\d+\.\d+\.\d+)\s+([0-9a-fA-F-]{17})\s+(\S+)` 分别取 IP、MAC、Type 三组捕获值；或直接改用 cmdlet `Get-NetNeighbor -AddressFamily IPv4` 直接拿到结构化对象（字段含 IPAddress、LinkLayerAddress、State） |
| 执行 `arp -d` 想清缓存刷新异常 ARP，结果报拒绝访问/权限不足（Access denied） | 清空 ARP 缓存（`arp -d *` 或 `arp -d <IP>`）属于修改网络栈状态的操作，需要以管理员身份运行命令提示符/PowerShell | 只读排查不需要管理员；确实需要刷新某条可疑缓存时在管理员终端单独删对应 IP（`arp -d 192.168.1.1`）或执行 `netsh interface ip delete arpcache`；不要随便在脚本里自动 `arp -d` 清空全表（清空瞬间会触发全网重新 ARP 广播，短暂影响局域网延迟） |

## 进阶实战：解析真实 ARP 表、剔除广播组播噪声、网关与 TUN 虚拟接口交叉核对

与其肉眼看几行 ARP 输出，不如写一段只读 PowerShell 解析脚本把「真实主机单播邻居」和「广播/组播底噪」分离出来，并结合系统默认路由网关和 `Get-NetNeighbor` 交叉核对。整个脚本只调用 `arp -a`、`Get-NetRoute`、`Get-NetNeighbor` 三个只读接口，不修改 ARP 缓存、不发送任何网络报文。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$raw = @(& arp -a 2>&1)
if ($LASTEXITCODE -ne 0) { throw "arp -a failed with $LASTEXITCODE" }

$interfaces = @()
$entries = @()
$curIf = $null
foreach ($line in $raw) {
    $s = "$line"
    if ($s -match 'Interface:\s+(\d+\.\d+\.\d+\.\d+)\s+---\s+(0x[0-9a-fA-F]+)') {
        $curIf = $matches[1]
        $interfaces += [pscustomobject]@{ Ip = $matches[1]; HexId = $matches[2] }
        continue
    }
    if ($s -match '^\s*(\d+\.\d+\.\d+\.\d+)\s+([0-9a-fA-F]{2}(?:-[0-9a-fA-F]{2}){5})\s+(\S+)') {
        $ip = $matches[1]
        $mac = $matches[2].ToLowerInvariant()
        $type = $matches[3]
        $kind = 'other'
        if ($mac -eq 'ff-ff-ff-ff-ff-ff' -or $mac.StartsWith('01-00-5e')) { $kind = 'broadcast_or_multicast' }
        elseif ($ip.EndsWith('.255')) { $kind = 'broadcast_or_multicast' }
        $entries += [pscustomobject]@{ Interface = $curIf; IP = $ip; MAC = $mac; Type = $type; Kind = $kind }
    }
}

Write-Output ("arp_parsed_interfaces={0} arp_total_entries={1}" -f @($interfaces | Sort-Object Ip -Unique).Count, $entries.Count)
$dynCount = @($entries | Where-Object { $_.Type -ieq 'dynamic' }).Count
$staCount = @($entries | Where-Object { $_.Type -ieq 'static' }).Count
Write-Output ("type_counts dynamic={0} static={1} other={2}" -f $dynCount, $staCount, ($entries.Count - $dynCount - $staCount))

$broadcastEntries = @($entries | Where-Object { $_.Kind -eq 'broadcast_or_multicast' }).Count
Write-Output ("broadcast_or_multicast_entries={0} unicast_host_entries={1}" -f $broadcastEntries, ($entries.Count - $broadcastEntries))

# 检查同一单播 MAC 是否对应多个单播 IP（虚拟路由/ARP 代理常见，仅作线索不直接判攻击）
$hostEntries = @($entries | Where-Object { $_.Kind -ne 'broadcast_or_multicast' -and -not $_.IP.StartsWith('224.') -and $_.IP -ne '255.255.255.255' })
$dupMac = $hostEntries | Group-Object MAC | Where-Object { $_.Count -gt 1 -and ($_.Group.IP | Sort-Object -Unique).Count -gt 1 }
Write-Output ("same_mac_multiple_ips_groups={0}" -f @($dupMac).Count)

# 默认网关对照（只读 Get-NetRoute，不发送任何报文）
$gateways = @(Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty NextHop -Unique)
foreach ($gw in $gateways) {
    $match = @($entries | Where-Object { $_.IP -eq $gw })
    $gwMac = if ($match.Count -gt 0) { ($match[0].MAC) } else { '<not-in-arp-cache>' }
    Write-Output ("default_gateway={0} arp_entry_count={1} mac={2}" -f $gw, $match.Count, $gwMac)
}

# 交叉验证现代 cmdlet Get-NetNeighbor（只读，同样不修改缓存）
$neighbors = @(Get-NetNeighbor -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.State -ne 'Unreachable' })
Write-Output ("Get-NetNeighbor_reachable_or_known_rows={0} (arp.exe 只显示本机视角动态/静态表，New/Permanent/Reachable 分类不同)" -f $neighbors.Count)

if ($entries.Count -gt 0) {
    foreach ($e in $entries) {
        if ($e.MAC -notmatch '^([0-9a-f]{2}-){5}[0-9a-f]{2}$') { throw "invalid MAC format: $($e.MAC)" }
    }
    $sample = $entries | Where-Object { $_.Kind -ne 'broadcast_or_multicast' } | Select-Object -First 3
    foreach ($s in $sample) {
        Write-Output ("sample_entry ip={0} mac={1} type={2} iface={3}" -f $s.IP, $s.MAC, $s.Type, $s.Interface)
    }
}
Write-Output 'ALL_ASSERTIONS_PASSED'
```

实测运行记录（Windows PowerShell 5.1.26100 + Windows 11 内置 arp.exe（全程只读查询，未执行任何 arp 写/删操作），退出码 0）——下面这段输出来自真实执行结果，可直接对照脚本各步逻辑看：

```text
arp_parsed_interfaces=3 arp_total_entries=17
type_counts dynamic=3 static=14 other=0
broadcast_or_multicast_entries=14 unicast_host_entries=3
same_mac_multiple_ips_groups=0
default_gateway=198.18.0.2 arp_entry_count=0 mac=<not-in-arp-cache>
default_gateway=192.168.1.1 arp_entry_count=1 mac=8c-a6-df-bb-5e-68
Get-NetNeighbor_reachable_or_known_rows=46 (arp.exe 只显示本机视角动态/静态表，New/Permanent/Reachable 分类不同)
sample_entry ip=192.168.1.1 mac=8c-a6-df-bb-5e-68 type=dynamic iface=192.168.1.104
sample_entry ip=192.168.1.108 mac=72-01-9f-a3-8e-2b type=dynamic iface=192.168.1.104
sample_entry ip=172.20.2.220 mac=00-15-5d-85-4f-b6 type=dynamic iface=172.20.0.1
ALL_ASSERTIONS_PASSED
```

在 Windows PowerShell 5.1 上实测解析结果揭示了这张机器 ARP 表的真实面貌：共识别出 `3` 个接口分块、`17` 条 ARP 记录，其中 `dynamic=3`、`static=14`——而这 **14 条 static 记录全部被识别为广播/组播映射**（`broadcast_or_multicast_entries=14`），也就是说整张表真正有意义的局域网单播邻居只有 **3 条** dynamic 条目（WLAN 下的网关 `192.168.1.1`、另一台局域网设备 `192.168.1.108`，以及 WSL 虚拟网段下的 `172.20.2.220`，其 MAC 前缀 `00-15-5d` 正是微软 Hyper-V 虚拟网卡标准 OUI 前缀！）。网关交叉核对也很有代表性：系统里有两个默认网关，`198.18.0.2`（代理软件的 TUN 虚拟网关）`arp_entry_count=0`（不在 ARP 表里，因为虚拟三层隧道不需要 ARP），而物理 WLAN 网关 `192.168.1.1` 有精确 1 条记录且 MAC 为 `8c-a6-df-bb-5e-68`。最后 `Get-NetNeighbor` 过滤掉 `Unreachable` 后返回了 `46` 行（比 `arp -a` 的 17 行多）——因为 `Get-NetNeighbor` 还会列出处于 `Reachable`（仍可达但未最近使用）、`Stale`（缓存陈旧待确认）及 `Permanent` 等多种邻居状态的条目，而 `arp.exe` 显示的是经典缓存视图；做程序化监控时更推荐 `Get-NetNeighbor` 按 `State` 筛选（如 `-eq 'Reachable'`），字段结构化还不用写正则解析。

## 实战中的取舍与相邻方案

ARP 表反映的是二层链路的邻居缓存，适合快速看本机直连网段情况；跨网段或安全取证场景别只盯着它。

- 日常排查网关 MAC 是否漂移：优先用 `arp -a` 或 `Get-NetNeighbor`，几秒内就能看清单播条目的类型和 MAC 变化。
- 怀疑 ARP 欺骗需要实时告警时：单看一次静态快照不够，改用持续轮询脚本记录网关 MAC 变化时间线，或用专业抓包工具观察 Gratuitous ARP 频率。
- 排查跨网段通信失败时：目标 IP 不在本机直连子网，ARP 表里本来就不会有目标主机条目，应转去查 `Get-NetRoute` 路由与网关连通性。
- 脚本里要结构化读取邻居状态时：优先选 `Get-NetNeighbor` 而不是正则解析 `arp.exe`，前者能按 `Reachable` / `Stale` 状态精确过滤。
