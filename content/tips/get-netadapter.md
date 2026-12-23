---
title: Get-NetAdapter 查网卡：区分物理与虚拟网卡、按 ifIndex 关联 IP 与哈希表键坑
slug: get-netadapter
summary: Get-NetAdapter 过滤物理网卡、按 ifIndex 关联 IP 与哈希表键类型坑。
category: network-security
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 与 7.7.1 (Windows 11)
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- network
- powershell
- cli
---

Windows 上查本机 IP 用 `ipconfig` 或 `Get-NetIPAddress` 就能看到一堆地址，但你经常分不清哪块是真实有线/无线网卡、哪块是 WSL、代理 TUN、蓝牙或 Hyper-V 虚拟网卡。要连网卡本身的链路状态、协商速率、驱动信息和接口索引一起看，得用 `Get-NetAdapter`。

这篇文章只讲**只读查询**（不改任何网卡启用/禁用或 IP 配置），在本机 PS 5.1 与 7.7.1 上实测 `-Physical`、`-IncludeHidden`、`.Virtual` 的区别，以及用 `ifIndex` 关联 `Get-NetIPAddress` 时两个最容易被忽略的坑。

## 操作与核心参数

最常用的只读查询写法：先拿网卡列表，再用 `ifIndex` 关联 IPv4 地址（键统一转成字符串避免类型不匹配）：

```powershell
# 全部非隐藏网卡；只看物理网卡用 -Physical，含隐藏接口用 -IncludeHidden
$adapters = Get-NetAdapter
$ips4 = Get-NetIPAddress -AddressFamily IPv4

# 建立 ifIndex -> Adapter 索引表（键统一 [string]）
$map = @{}
foreach ($a in $adapters) { $map[[string]$a.ifIndex] = $a }

foreach ($ip in $ips4) {
    $nic = $map[[string]$ip.InterfaceIndex]
    [pscustomobject]@{
        Interface = if ($nic) { $nic.Name } else { "未匹配接口 ($($ip.InterfaceIndex))" }
        Status    = if ($nic) { $nic.Status } else { 'Unknown' }
        IPAddress = $ip.IPAddress
        PrefixLen = $ip.PrefixLength
    }
}
```

| 参数 / 属性 | 实测含义与行为 | 注意事项 |
|---|---|---|
| 默认（不加参数） | 返回非隐藏网卡列表（含真实物理网卡和常见的 WSL、代理、蓝牙等可见虚拟适配器） | 本机一次返回 5 块（数量随你本机虚拟化/代理环境而变） |
| `-Physical` | 过滤 `HardwareInterface` 为真（硬件物理接口） | 本机返回 2 块物理网卡；注意它按硬件标志过滤，不完全等于按 `.Virtual -eq $false` |
| `.Virtual` 属性 | CIM 属性表示适配器是否为虚拟接口 | 实测与 `-Physical` 过滤出的数量并不总是互补，写脚本明确自己要按哪个字段判断 |
| `-IncludeHidden` | 包含隐藏的网络适配器（本机实测列表从 5 扩到 20） | 能看到更多系统/底层接口，适合做接口索引补全与底层排障 |
| `ifIndex` / `InterfaceIndex` | 网卡接口索引（如 13、18 等） | `Get-NetIPAddress` 上的关联列叫 `InterfaceIndex`，`Get-NetRoute` 上叫 `InterfaceIndex`，而 `Get-NetAdapter` 两个名字都有（`ifIndex`/`InterfaceIndex`） |
| `Status` / `LinkSpeed` / `Speed` | `Status` 为 `Up` / `Disconnected` 等；`LinkSpeed` 是带单位文本，`Speed` 是 UInt64 原始 bps 数值 | 算带宽或比较速率大小请读 `Speed`，不要直接比 `LinkSpeed` 字符串 |

## 本机实测：网卡过滤数量、ifIndex 关联率与哈希表键类型测试

基础脚本在 PS 5.1 下分别调用 `Get-NetAdapter`、`-Physical`、`-IncludeHidden`，统计状态分组和 `Virtual` 属性为真的数量；再把全部 IPv4 地址按 `[string]` 键的哈希表关联到网卡，对比默认网卡列表与 `-IncludeHidden` 列表各自能关联上多少个 IPv4 地址，并直接验证字符串键哈希表用 int 去取值的返回结果。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`powershell -File .\demo.ps1`），你可以直接复制保存后运行复现：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$all = @(Get-NetAdapter)
$phys = @(Get-NetAdapter -Physical)
$virtualProp = @($all | Where-Object { $_.Virtual -eq $true })

$statusGroups = $all | Group-Object Status | Sort-Object Name | ForEach-Object { "$($_.Name):$($_.Count)" }

# 通过 ifIndex 关联 Get-NetIPAddress（用 [string] 统一哈希表键类型）
$byIdx = @{}
foreach ($a in $all) { $byIdx[[string]$a.ifIndex] = $a }
$ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop)
$joinedCount = 0
foreach ($ip in $ips) {
  if ($byIdx.ContainsKey([string]$ip.InterfaceIndex)) { $joinedCount++ }
}

$allInclHidden = @(Get-NetAdapter -IncludeHidden)
$byIdxHidden = @{}
foreach ($a in $allInclHidden) { $byIdxHidden[[string]$a.ifIndex] = $a }
$joinedHidden = 0
foreach ($ip in $ips) {
  if ($byIdxHidden.ContainsKey([string]$ip.InterfaceIndex)) { $joinedHidden++ }
}

# 键类型差异演示：字符串键的哈希表用 int 索引取值
$probeHt = @{ '123' = 'hit' }
$intKeyHit = ($probeHt[123] -eq 'hit')
$strKeyHit = ($probeHt['123'] -eq 'hit')

# 找一块 Up 的网卡演示 LinkSpeed 文本与 Speed 原始 bps
$upAdapters = @($all | Where-Object Status -eq 'Up')
$sampleLine = 'no_up_adapter'
if ($upAdapters.Count -gt 0) {
  $s = $upAdapters[0]
  $hasV4 = @($ips | Where-Object { $_.InterfaceIndex -eq $s.ifIndex }).Count -gt 0
  $sampleLine = "name=$($s.Name) ifIndex=$($s.ifIndex) Status=$($s.Status) LinkSpeed_text=$($s.LinkSpeed) Speed_raw_type=$($s.Speed.GetType().Name) has_ipv4=$hasV4"
}

if ($all.Count -lt 1 -or $phys.Count -gt $all.Count -or $joinedCount -lt 1) { throw 'adapter join assertions failed' }
if ($joinedHidden -lt $joinedCount -or $allInclHidden.Count -lt $all.Count) { throw 'IncludeHidden superset check failed' }
if ($intKeyHit -or -not $strKeyHit) { throw 'hashtable int vs string key expectation failed' }

Write-Output ("ps_version=$($PSVersionTable.PSVersion)")
Write-Output ("all_adapters=$($all.Count) Get-NetAdapter_-Physical=$($phys.Count) Virtual_prop_true=$($virtualProp.Count) diff=$($all.Count - $phys.Count)")
Write-Output ("status_breakdown=" + ($statusGroups -join ', '))
Write-Output ("ipv4_addresses_total=$($ips.Count) matched_by_default_adapters=$joinedCount matched_with_IncludeHidden=$joinedHidden (adapters_with_IncludeHidden=$($allInclHidden.Count))")
Write-Output ("hashtable_key_type_check string_key_lookup=$strKeyHit int_key_lookup=$intKeyHit")
Write-Output ("sample_up_adapter: " + $sampleLine)
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 的真实输出如下（本次执行退出码为 0）：

```text
ps_version=5.1.26100.10248
all_adapters=5 Get-NetAdapter_-Physical=2 Virtual_prop_true=3 diff=3
status_breakdown=Disconnected:2, Up:3
ipv4_addresses_total=8 matched_by_default_adapters=5 matched_with_IncludeHidden=7 (adapters_with_IncludeHidden=20)
hashtable_key_type_check string_key_lookup=True int_key_lookup=False
sample_up_adapter: name=Mihomo ifIndex=13 Status=Up LinkSpeed_text=100 Gbps Speed_raw_type=UInt64 has_ipv4=True
ALL_ASSERTIONS_PASSED
```

![Get-NetAdapter 查网卡：区分物理与虚拟网卡、按 ifIndex 关联 IP 与哈希表键坑 终端实测输出截图](/images/get-netadapter-output.png)

最值得细看的是 IPv4 关联那一行：本机 `Get-NetIPAddress -AddressFamily IPv4` 返回了 8 个地址，但默认 `Get-NetAdapter` 只列出了其中 5 块对应网卡（`matched_by_default_adapters=5`）；加上 `-IncludeHidden` 后网卡列表扩到 20 块，能关联上的地址增加到 7 个，**仍有 1 个 IPv4 地址在 NetAdapter 里找不到对应网卡**（属于未在 NetAdapter 接口集暴露的特殊内核接口）。这告诉我们：按 `ifIndex` 关联网卡时字典查不到是很正常的业务情况，必须留 `$null` 兜底分支，不能直接 `$nic.Name` 裸取属性报错或误过滤数据。哈希表测试 `string_key_lookup=True int_key_lookup=False` 则证明另一件事：键是字符串 `'123'` 时，用整数 `123` 去 `$ht[123]` 取值返回的是 `$null`——PowerShell 哈希表按原始键类型判等，把两边都显式转 `[string]`（或都转 `[int]`）才不会静默漏查。样本 `Up` 网卡还展示了 `LinkSpeed` 是 `100 Gbps` 这样的格式化字符串而 `Speed_raw_type=UInt64`。

## 常见报错与排查对照

写网卡巡检脚本时常见的问题与对应处理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 关联 IP 地址时漏掉部分网卡或脚本报属性为空 | 默认 `Get-NetAdapter` 不含隐藏接口；`Get-NetIPAddress` 里也存在不在 NetAdapter 暴露的特殊接口 | 关联查找加 `if ($null -eq $nic)` 兜底；需要隐藏接口补全时显式加 `-IncludeHidden`，但仍保留未匹配分支 |
| 用接口索引去哈希表查网卡，明明显示有这块卡却查出来是空 | 一边用 `[string]$ifIndex` 做键，另一边拿整数 `InterfaceIndex` 直接索引哈希表 | 构造和查询两侧统一类型：都写 `[string]$idx`，或统一转成整数键 |
| 按速率从高到低排序网卡，结果 `100 Mbps` 排在 `1 Gbps` 前面或速率比较错误 | 直接比较了 `LinkSpeed` 文本字符串（按字典序而非数值带宽） | 改用数值属性 `Speed`（单位 bps 的 UInt64）排序和比较；显示时再格式化成易读字符串 |
| 按名称查指定网卡时报 `CmdletizationQuery_NotFound_Name` 红字错误 | 网卡别名写错或已被改名/卸载，`Get-NetAdapter -Name` 找不到对象默认抛非终止错误（在 `$ErrorActionPreference='Stop'` 下直接中断） | 容错脚本用 `Get-NetAdapter -Name $name -ErrorAction SilentlyContinue` 后判断返回是否为空（本文进阶实测返回空数组） |
| 采集脚本把全部网卡的 MAC 地址、GUID、IP 一股脑发去外部日志平台 | 未筛选输出字段，直接 `ConvertTo-Json` 序列化了整个 CIM 对象 | 只 `Select-Object` 输出排障必需字段（如 `Name, ifIndex, Status, LinkSpeed`），外发数据前明确脱敏 |

## 进阶实战：多维只读关联视图（IPv4/IPv6/默认网关）与异常路径验证

进阶脚本在 PowerShell 7.7.1 上把 `Get-NetAdapter`（显式 `-IncludeHidden:$false`）、`Get-NetIPAddress`（IPv4 与 IPv6 分组计数）、`Get-NetRoute`（`0.0.0.0/0` 与 `::/0` 非零下一跳默认路由）按 `InterfaceIndex` 聚合到同一张表里，并测试查询不存在网卡时的异常 FQID 与 `-ErrorAction SilentlyContinue` 行为。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$all = @(Get-NetAdapter -IncludeHidden:$false)
$ips4 = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop)
$ips6 = @(Get-NetIPAddress -AddressFamily IPv6 -ErrorAction SilentlyContinue)
$gw = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Where-Object { $_.NextHop -ne '0.0.0.0' })
$defaultV6Gw = @(Get-NetRoute -DestinationPrefix '::/0' -ErrorAction SilentlyContinue | Where-Object { $_.NextHop -ne '::' })

# 以 ifIndex 聚合每块网卡的 IPv4/IPv6 数与默认路由数（不打印具体 IP 或 MAC 地址）
$v4ByIf = @{}
foreach ($g in ($ips4 | Group-Object InterfaceIndex)) { $v4ByIf[[string]$g.Name] = $g.Count }
$v6ByIf = @{}
foreach ($g in ($ips6 | Group-Object InterfaceIndex)) { $v6ByIf[[string]$g.Name] = $g.Count }
$gwIfSet = @{}
foreach ($r in ($gw + $defaultV6Gw)) { $gwIfSet[[string]$r.InterfaceIndex] = $true }

$rows = foreach ($a in $all) {
  $k = [string]$a.ifIndex
  [pscustomobject]@{
    Name = $a.Name
    IfIndex = $a.ifIndex
    Status = $a.Status
    Hardware = $a.HardwareInterface
    V4Count = $(if ($v4ByIf.ContainsKey($k)) { $v4ByIf[$k] } else { 0 })
    V6Count = $(if ($v6ByIf.ContainsKey($k)) { $v6ByIf[$k] } else { 0 })
    HasDefaultGw = $gwIfSet.ContainsKey($k)
  }
}

$upWithGw = @($rows | Where-Object { $_.Status -eq 'Up' -and $_.HasDefaultGw })
$physCount = @($all | Where-Object { $_.HardwareInterface -eq $true }).Count

# 查询不存在网卡的真实报错与 -ErrorAction SilentlyContinue 行为
$notFoundCaught = $false
$notFoundFqid = ''
try {
  Get-NetAdapter -Name 'NoSuchAdapter-DevTips-99999' -ErrorAction Stop | Out-Null
} catch {
  $notFoundCaught = $true
  $notFoundFqid = $_.FullyQualifiedErrorId
}
$quietResult = @(Get-NetAdapter -Name 'NoSuchAdapter-DevTips-99999' -ErrorAction SilentlyContinue)

if ($all.Count -lt 1 -or -not $notFoundCaught -or $quietResult.Count -ne 0 -or $upWithGw.Count -lt 1) { throw 'advanced adapter assertions failed' }

Write-Output ("ps_version=$($PSVersionTable.PSVersion) adapters=$($all.Count) HardwareInterface_true=$physCount")
foreach ($r in ($rows | Select-Object -First 6)) {
  Write-Output ("  ifIndex=$($r.IfIndex) name=$($r.Name) status=$($r.Status) hw=$($r.Hardware) v4=$($r.V4Count) v6=$($r.V6Count) defGw=$($r.HasDefaultGw)")
}
Write-Output ("up_and_has_default_gateway_count=$($upWithGw.Count) names=$(($upWithGw | ForEach-Object Name) -join ',')")
Write-Output ("missing_adapter_error: caught=$notFoundCaught fqid=$notFoundFqid silently_continue_count=$($quietResult.Count)")
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
ps_version=7.7.1 adapters=5 HardwareInterface_true=2
  ifIndex=18 name=以太网 status=Disconnected hw=True v4=1 v6=0 defGw=False
  ifIndex=13 name=Mihomo status=Up hw=False v4=1 v6=0 defGw=True
  ifIndex=8 name=蓝牙网络连接 status=Disconnected hw=False v4=1 v6=0 defGw=False
  ifIndex=54 name=vEthernet (WSL (Hyper-V firewall)) status=Up hw=False v4=1 v6=1 defGw=False
  ifIndex=2 name=WLAN status=Up hw=True v4=1 v6=0 defGw=True
up_and_has_default_gateway_count=2 names=Mihomo,WLAN
missing_adapter_error: caught=True fqid=CmdletizationQuery_NotFound_Name,Get-NetAdapter silently_continue_count=0
ALL_ASSERTIONS_PASSED
```

聚合视图把「哪块网卡真正承担默认出口」一眼看清：本机 `status=Up` 且带默认网关（`defGw=True`）的接口只有 2 个——`Mihomo`（代理隧道网卡，`hw=False`）和 `WLAN`（真实无线网卡，`hw=True`）；`vEthernet (WSL (Hyper-V firewall))` 虽然 `Up` 且 `v4=1`、`v6=1`，但 `defGw=False`，不会抢默认出口路由；而有线 `以太网` 和蓝牙网卡处于 `Disconnected`。注意这里依然没有打印任何具体 IP 或 MAC 地址（只输出计数与布尔状态），做日常巡检报表既清晰又少泄露内网拓扑。末尾异常测试也很实用：查询不存在的网卡名时 `caught=True`，真实 `FullyQualifiedErrorId` 是 `CmdletizationQuery_NotFound_Name,Get-NetAdapter`；改用 `-ErrorAction SilentlyContinue` 后 `silently_continue_count=0`（安静返回空集合，脚本可用 `@(...)` 包住直接 `.Count` 判断而不抛错）。

## 注意事项与适用边界

- 网卡 `Name`（别名）用户可以随时重命名（例如把「以太网」改成「办公网」），长期脚本依赖稳定标识时优先记接口 `InterfaceGuid` 或物理网卡描述 `InterfaceDescription` 辅助核对，但 `ifIndex` 重启或重装驱动后也可能变化，不要把 `ifIndex` 当永久硬件 ID
- `Get-NetAdapter` 属于 NetTCPIP / NetAdapter CDXML 模块，只存在于 Windows；在 Linux/macOS 的 PowerShell 7 上不可用（跨平台脚本请检测 `$IsWindows`）
- 本文所有命令均为只读查询；网上部分教程下一步就是 `Disable-NetAdapter` / `Restart-NetAdapter`，在生产或远程桌面机器上执行会断网，执行前务必确认影响面
- 存在代理 TUN 或 VPN 网卡（如本文机器上的 Mihomo）时，对外访问出口走的是哪块逻辑隧道与底层物理 WLAN 可能分离，单看 `Get-NetIPAddress` 的源地址选择结合路由表（`Get-NetRoute`）判断更准确

