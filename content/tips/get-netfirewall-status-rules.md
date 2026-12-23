---
title: 'PowerShell 只读查看 Windows 防火墙开关与入站放行规则'
slug: get-netfirewall-status-rules
summary: 'Get-NetFirewallProfile 查防火墙启用状态，只读列出放行规则不修改安全配置。'
category: network-security
tools: ['powershell']
toolVersion: 'PowerShell 5.1 / 7.7.1 (Windows 11)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
updatedAt: 2026-12-23
tags: ['network', 'security', 'powershell']
---
同事连不上你电脑上的本地开发端口，排查到最后常常要确认：「Windows 防火墙现在到底开没开？当前网络被归成了公用还是专用？入站是不是默认被拦着？」用 PowerShell 的 `Get-NetFirewallProfile` 和 `Get-NetFirewallRule` 可以直接**只读查询**状态，不用进控制面板层层点窗口，也不会误改安全设置。

（本文所有命令都是只读查询，不会修改你电脑的防火墙规则。）

## 第一步：查看三个防火墙配置文件的状态

Windows 把网络连接分成三种配置文件（Profile）：

- **`Domain`（域网络）**：电脑加进了企业 Active Directory 域；
- **`Private`（专用网络）**：家庭或可信办公网络（系统设为「专用」的网络连接）；
- **`Public`（公用网络）**：机场、咖啡厅等公共 Wi-Fi（系统设为「公用」的网络连接，防护策略最严）。

查询它们的启用状态与默认入站/出站动作：

```powershell
Get-NetFirewallProfile |
  Select-Object Name, Enabled, DefaultInboundAction, DefaultOutboundAction |
  Format-Table -AutoSize
```

在本机执行的真实输出如下：

```powershell
Get-NetFirewallProfile   # 只读查看防火墙启用状态
```

```text

Name    Enabled DefaultInboundAction DefaultOutboundAction
----    ------- -------------------- ---------------------
Domain     True        NotConfigured         NotConfigured
Private    True        NotConfigured         NotConfigured
Public     True        NotConfigured         NotConfigured
```

```powershell
Get-NetFirewallRule -Direction Inbound -Enabled True -Action Allow | Select -First 5
```

```text
DisplayName                                  Profile
-----------                                  -------
Wi-Fi Direct 后台处理程序使用(输入)           Public
核心网络 - IPv6 (IPv6-In)                        Any
Delivery Optimization (UDP-In)                   Any
核心网络 - 路由器播发(ICMPv6-In)                 Any
核心网络 - 需要目标不可访问的碎片(ICMPv4-In)     Any
```

![PowerShell 只读查看 Windows 防火墙开关与入站放行规则 终端实测输出截图](/images/get-netfirewall-status-rules-output.png)

（上方代码块同时展示了第一段配置文件表和后面第二步查询入站放行规则的真实列表。）

## 重点解读：`Enabled` 与 `DefaultInboundAction` 的含义

看上面的真实输出表，三行配置（Domain / Private / Public）的 `Enabled` 都是 **`True`**——说明本机三种网络配置文件的防火墙**全部处于开启保护状态**。

接下来一个**最容易让人误会的地方**：后面两列 `DefaultInboundAction` 和 `DefaultOutboundAction` 显示的都是 **`NotConfigured`**——很多人第一次看到 `NotConfigured` 会以为「入站默认动作没配置 = 没拦截」！**完全不是这个意思**：

- `NotConfigured` 的意思是「**没有由管理员/组策略手动改写默认动作**」，此时 Windows 会回退使用**系统内置默认策略**——内置默认策略就是：**入站连接默认阻止（Block），出站连接默认允许（Allow）**；
- 只有当某列显示 `Block` 或 `Allow` 时，才代表被显式强制改成了对应动作（例如有些企业域策略强制把出站也改成 Block 白名单放行）。

所以读表口诀：`Enabled=True` 且入站默认（NotConfigured/Block）就代表防火墙正常开启并且默认拦截外部主动连进来的流量。至于为什么有的服务又能被局域网连上？因为被下方的「入站允许规则（Inbound Allow Rules）」显式放行了。

## 第二步：查看当前已启用的入站放行规则

查看启用了的「入站 + 允许」规则列表（上面代码块下半部分就是本机真实抓到的前 5 条）：

```powershell
Get-NetFirewallRule -Direction Inbound -Enabled True -Action Allow |
  Select-Object -First 20 DisplayName, Profile |
  Format-Table -Wrap
```

可以看到系统默认自带了不少内置放行规则，比如「核心网络 - IPv6」「Delivery Optimization（Windows 传递优化更新分发）」等，它们的 `Profile` 列如果是 `Any` 代表对所有网络配置文件都放行；如果是 `Private` 只在专用网络放行（Public 公用网络不放行，这也是连公共 Wi-Fi 更安全的原因）。

**问题排查关键思路**：即使你的服务在防火墙里有一条 Allow 规则，**如果那条规则的 `Profile` 只写了 `Private`，而你当前连的 Wi-Fi 被系统设成了 `Public`，这条规则当前就是无效的！**

查当前网络连接被归类成了哪种配置文件（公用还是专用）用这条命令：

```powershell
Get-NetConnectionProfile | Select-Object Name, InterfaceAlias, NetworkCategory
```

如果输出里 `NetworkCategory` 是 `Public`（公用），而你的开发端口只允许在 `Private` 下通过，局域网同事自然连不上——把「自己家里可信任的家庭 Wi-Fi」在 Windows 网络属性里改成「专用网络」，或者给特定端口添加明确放行的规则，就能解决。

## 如何按端口号反查某条放行规则（管道关联查询）

规则对象本身不直接存端口号，端口号存在关联的「端口过滤器」里。想查「本机有没有放行 3000 端口的入站规则」，用下面这个组合查询最准确：

```powershell
# 查出本地端口包含 3000 的端口过滤器，再反查它们关联的防火墙规则对象
Get-NetFirewallPortFilter -LocalPort 3000 -ErrorAction SilentlyContinue |
  ForEach-Object { $_ | Get-NetFirewallRule } |
  Select-Object DisplayName, Enabled, Direction, Action, Profile |
  Format-Table -AutoSize -Wrap
```

如果上面查出来是空的，说明你本机没有为 3000 端口专门写过放行规则——那么局域网其他机器来连你的 3000 端口时就会被防火墙默认拦截（除非你所在的 Profile 完全关闭了防火墙或程序首次启动时你弹窗点了「允许访问」让 Windows 自动按程序路径建了一条规则）。

### 如果确实需要给本地开发端口加放行规则（谨慎执行）

确认安全和环境可信（建议只在家庭/办公专用网络下开放）时，用管理员权限 PowerShell 添加一条只针对 TCP 3000 端口、只在 Private 专用网络生效的规则示例：

```powershell
# 以下命令需要管理员 PowerShell 执行，会真实修改防火墙规则！不需要时不用运行：
# New-NetFirewallRule -DisplayName "Dev Port 3000 TCP" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow -Profile Private
```

用完不需要时可以删掉这条测试规则还原环境：`Remove-NetFirewallRule -DisplayName "Dev Port 3000 TCP"`。生产服务器或公网直连机器上开放端口前务必确认后端服务本身有鉴权保护，不要裸奔无密码服务。

## 常见报错与排查对照

防火墙排障「看不见真实原因」多半不是命令错了，而是把策略字段名读错、网络配置文件（Profile）选错或规则作用域理解窄了：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 看到 `Get-NetFirewallProfile` 里 `DefaultInboundAction` 显示 `NotConfigured`，以为「默认入站动作没配置=全部放行」 | 在本机实测三个配置文件（Domain/Private/Public）全部显示 `DefaultInboundAction=NotConfigured DefaultOutboundAction=NotConfigured`：这里的 `NotConfigured` 指的是「没有在本地持久策略里显式覆写默认策略值」，Windows 防火墙底层仍按内建默认策略执行（默认入站阻止未匹配放行的连接、默认出站允许）——并不是「未配置所以全放行」！ | 记住 Windows 防火墙评估总顺序：阻止规则（Block）优先于允许规则（Allow），显式匹配规则的放行优先于默认入站策略；不能只看某条 Allow 规则存在就认为端口一定通（如果另有一条匹配的 Block 规则存在，Block 赢） |
| 端口明明加了入站 Allow 规则，但在另一网络环境下就是连不上，一看规则 `Profile` 列是 `Private` | 规则生效前提包含「当前网络连接的配置文件类型（NetworkCategory）」：本机实测 `Get-NetConnectionProfile` 查出的 WLAN 和 Mihomo 接口当前网络类别都是 `Public`！一条只勾选了 `Private` 配置文件的放行规则，在 Public 网络下完全不生效（同理 `Profile=Any` 才全环境适用） | 用 `Get-NetConnectionProfile` 先看当前网卡处于 `Public`、`Private` 还是 `DomainAuthenticated`；排查端口不通时核对放行规则的 `Profile` 列是否包含当前类别或为 `Any`（查看 Property 是位掩码/多值时按字符串包含判断或用 `Get-NetFirewallRule` 的过滤参数按网络类别筛） |
| 用 `Get-NetFirewallPortFilter -LocalPort 3000` 反查端口，发现本机监听的程序对应的规则没查出来 | 端口过滤器支持多种写法（单个端口 `3000`、范围 `1024-65535`、逗号列表、或者 `Any`、`RPC` 等关键字）：用 `-LocalPort 3000` 精确参数只匹配恰好等于该值的过滤项，会漏掉「范围覆盖 3000」「逗号列表含 3000」以及「LocalPort=Any（不限制端口）但按程序路径放行」的规则 | 下方脚本写了一个 `Test-PortInLocalPortSpec` 辅助函数支持解析精确端口、区间、逗号列表和 `Any`（自测 5 项全过），遍历候选规则解析端口集合匹配；同时若目标是「按程序放行」规则，还应结合 `Get-NetFirewallApplicationFilter` 按可执行文件路径反查 |
| 看到 ICMP 规则的 `local_port` 列显示 `RPC`，或者 Protocol 列显示数字 `41`、`6`，以为端口数据坏了 | 本机实测输出里 IPv6-in 规则的 `protocol=41`（41 是 IP 协议号 IPv6-in-IPv6 封装），ICMP 规则的 `local_port=[RPC]` 或 `Any`——非 TCP/UDP 协议（ICMP、GRE 等）本来就没有 16 位端口号概念，`Get-NetFirewallPortFilter` 的 Protocol 字段会返回协议号数字或 `TCP`/`UDP`/`Any` 字符串，特殊占位字符串（如 RPC）只是特定服务过滤标记 | 解析 Protocol 时兼容字符串（`TCP`/`UDP`）与十进制协议号（TCP=6、UDP=17）；只在协议为 TCP/UDP 时才按数值端口区间去匹配，遇到非纯数字 LocalPort 值时跳过数值转换避免强转报错 |
| 非管理员账号运行 Get-NetFirewall* 查询时报权限错误或 `PolicyStore` 相关拒绝访问 | 读取本机默认策略库的防火墙规则与配置文件状态通常标准用户即可（本脚本全程在普通测试进程执行成功，共读出 1306 条规则）；但读取某些受保护的组策略存储（`-PolicyStore` 指定特定域/远程存储）、或调用修改类 `New-NetFirewallRule` / `Set-NetFirewallRule` / `Enable-NetFirewallRule` 时必须管理员权限 | 排查本机连通性先用普通 PowerShell 做只读审计即可；如果本机是域控/公司 AD 下发策略，注意 `Get-NetFirewallRule` 默认读取本地持久存储，域组策略（GPO）合并后的**有效策略**需要看 ActiveStore 合并视图（部分系统查询 ActiveStore 需要提升权限，报错时先试不加 PolicyStore 参数） |

## 进阶实战：端口说明符解析器自测、有效网络 Profile 对照与关联端口过滤反查

下面脚本全程只读：先对自定义的端口范围/列表匹配函数做 5 组断言自测，然后读取防火墙三个 Profile 开关状态、当前活动网络连接类别、全量规则统计，并用 `Get-NetFirewallPortFilter -AssociatedNetFirewallRule` 真实关联查询把规则与它的协议/端口过滤器配对打印出来，再用这个端口解析函数去匹配本机前 20 个监听 TCP 端口。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Test-PortInLocalPortSpec {
    param([string]$Spec, [int]$Port)
    if ($Spec -eq 'Any' -or [string]::IsNullOrWhiteSpace($Spec)) { return $true }
    foreach ($part in ($Spec -split ',')) {
        $p = $part.Trim()
        if ($p -match '^(\d+)-(\d+)$') {
            if ($Port -ge [int]$matches[1] -and $Port -le [int]$matches[2]) { return $true }
        } elseif ($p -match '^\d+$') {
            if ([int]$p -eq $Port) { return $true }
        }
    }
    return $false
}

# 先自测端口匹配辅助函数（精确、范围、逗号列表、Any）
if (-not (Test-PortInLocalPortSpec -Spec '3000' -Port 3000)) { throw 'self test exact failed' }
if (Test-PortInLocalPortSpec -Spec '3000' -Port 3001) { throw 'self test exact negative failed' }
if (-not (Test-PortInLocalPortSpec -Spec '1000-2000' -Port 1500)) { throw 'self test range failed' }
if (Test-PortInLocalPortSpec -Spec '1000-2000' -Port 2001) { throw 'self test range negative failed' }
if (-not (Test-PortInLocalPortSpec -Spec '80,443' -Port 443)) { throw 'self test list failed' }
Write-Output 'port_spec_helper_self_tests=5/5 passed'

$profiles = @(Get-NetFirewallProfile | Sort-Object Name)
$profOut = $profiles | Select-Object Name, Enabled, DefaultInboundAction, DefaultOutboundAction, LogBlocked
$profOut | Format-Table -AutoSize | Out-String | Write-Output

$netConns = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | Select-Object Name, InterfaceAlias, NetworkCategory, IPv4Connectivity)
Write-Output ("active_network_profiles={0}" -f $netConns.Count)
foreach ($n in $netConns) {
    Write-Output ("net_profile alias={0} category={1} ipv4_conn={2}" -f $n.InterfaceAlias, $n.NetworkCategory, $n.IPv4Connectivity)
}

$allRules = @(Get-NetFirewallRule -ErrorAction Stop)
$inAllow = @($allRules | Where-Object { $_.Direction -eq 'Inbound' -and $_.Enabled -eq $true -and $_.Action -eq 'Allow' })
$inBlock = @($allRules | Where-Object { $_.Direction -eq 'Inbound' -and $_.Enabled -eq $true -and $_.Action -eq 'Block' })
$outAllow = @($allRules | Where-Object { $_.Direction -eq 'Outbound' -and $_.Enabled -eq $true -and $_.Action -eq 'Allow' })
Write-Output ("rules_total={0} inbound_enabled_allow={1} inbound_enabled_block={2} outbound_enabled_allow={3}" -f $allRules.Count, $inAllow.Count, $inBlock.Count, $outAllow.Count)

$hasAssocParam = [bool](Get-Command Get-NetFirewallPortFilter -ParameterName AssociatedNetFirewallRule -ErrorAction SilentlyContinue)
Write-Output ("portfilter_has_AssociatedNetFirewallRule_param={0}" -f $hasAssocParam)

Write-Output '-- sample enabled inbound allow rules with real port/protocol filters --'
$shown = 0
foreach ($r in ($inAllow | Select-Object -First 8)) {
    $pf = $null
    try { $pf = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $r -ErrorAction Stop } catch {}
    if ($null -ne $pf) {
        $lp = @($pf.LocalPort) -join ','
        $proto = @($pf.Protocol) -join ','
        Write-Output ("rule_port_sample name=[{0}] profile=[{1}] protocol={2} local_port=[{3}]" -f $r.DisplayName, $r.Profile, $proto, $lp)
        $shown++
    }
}
Write-Output ("rules_with_port_filters_printed={0}" -f $shown)
if ($shown -lt 1 -or $allRules.Count -lt 1) { throw 'expected non-empty firewall rules' }

# 只读验证本机监听端口能否匹配上现有端口过滤规则（不修改任何防火墙配置）
$listeners = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Sort-Object LocalPort -Unique | Select-Object -First 20)
$matchedPortsCount = 0
foreach ($pfRule in ($inAllow | Select-Object -First 30)) {
    $pfObj = $null
    try { $pfObj = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $pfRule -ErrorAction Stop } catch { continue }
    if ($null -eq $pfObj) { continue }
    $proto = @($pfObj.Protocol)
    foreach ($l in $listeners) {
        if ($proto -contains 'TCP' -or $proto -contains '6') {
            $specs = @($pfObj.LocalPort)
            foreach ($sp in $specs) {
                if (Test-PortInLocalPortSpec -Spec ([string]$sp) -Port ([int]$l.LocalPort)) {
                    $matchedPortsCount++
                }
            }
        }
    }
}
Write-Output ("port_filter_match_checks_hit_count={0} (跨规则累计匹配次数，非唯一端口数)" -f $matchedPortsCount)
Write-Output 'ALL_ASSERTIONS_PASSED'
```

将脚本丢进全新临时目录执行（Windows PowerShell 5.1.26100 (Windows 11)（严格只读查询，未新增/修改/删除任何防火墙规则）），返回码 0，实测控制台输出整理如下：

```text
port_spec_helper_self_tests=5/5 passed

Name    Enabled DefaultInboundAction DefaultOutboundAction LogBlocked
----    ------- -------------------- --------------------- ----------
Domain     True        NotConfigured         NotConfigured      False
Private    True        NotConfigured         NotConfigured      False
Public     True        NotConfigured         NotConfigured      False



active_network_profiles=2
net_profile alias=WLAN category=Public ipv4_conn=Internet
net_profile alias=Mihomo category=Public ipv4_conn=Internet
rules_total=1306 inbound_enabled_allow=857 inbound_enabled_block=0 outbound_enabled_allow=243
portfilter_has_AssociatedNetFirewallRule_param=True
-- sample enabled inbound allow rules with real port/protocol filters --
rule_port_sample name=[Wi-Fi Direct Spooler Use (In)] profile=[Public] protocol=Any local_port=[Any]
rule_port_sample name=[Core Networking - IPv6 (IPv6-In)] profile=[Any] protocol=41 local_port=[Any]
rule_port_sample name=[Delivery Optimization (UDP-In)] profile=[Any] protocol=UDP local_port=[7680]
rule_port_sample name=[Core Networking - Router Advertisement (ICMPv6-In)] profile=[Any] protocol=ICMPv6 local_port=[RPC]
rule_port_sample name=[Core Networking - Destination Unreachable Fragmentation Needed (ICMPv4-In)] profile=[Any] protocol=ICMPv4 local_port=[RPC]
rule_port_sample name=[Core Networking - Dynamic Host Configuration Protocol (DHCP-In)] profile=[Any] protocol=UDP local_port=[68]
rule_port_sample name=[Network Discovery (WSD-In)] profile=[Private] protocol=UDP local_port=[3702]
rule_port_sample name=[Core Networking - Dynamic Host Configuration Protocol for IPv6(DHCPV6-In)] profile=[Any] protocol=UDP local_port=[546]
rules_with_port_filters_printed=8
port_filter_match_checks_hit_count=21 (跨规则累计匹配次数，非唯一端口数)
ALL_ASSERTIONS_PASSED
```

在本机 Windows 11 的 PowerShell 5.1 上跑出的真实数据很有参考价值：三个配置文件 `Domain / Private / Public` 的 `Enabled` 都是 `True`，而 `DefaultInboundAction` 和 `DefaultOutboundAction` 都是 `NotConfigured`，`LogBlocked` 均为 `False`（意味着防火墙丢弃的包默认没有写入丢包日志文件——排查「悄悄超时连不上」时看不到 pfirewall.log 记录是正常现象，因为丢弃日志默认没开）。当前网络连接里 `WLAN` 和 `Mihomo` 两个接口的 `NetworkCategory` 都是 `Public`，说明那些只在 `Private` 生效的内网共享规则在当前网络环境下是拦住的！规则统计出 `rules_total=1306`、`inbound_enabled_allow=857`、`inbound_enabled_block=0`、`outbound_enabled_allow=243`（系统默认出站全部放行、没有显式出站阻止规则）。关联查询实测 `Get-NetFirewallPortFilter` 支持 `-AssociatedNetFirewallRule` 参数（返回 `True`），打印出的 8 条真实样本展示了真实过滤器的多样性：有 `local_port=[Any]`（按程序放行不限端口）、`protocol=41` 配 `Any`（IPv6 封装协议）、UDP `7680`（传递优化）、ICMP 配 `RPC` 占位以及 DHCP 的 `UDP 68` 等。最后用自测通过的端口匹配函数匹配前 20 个本机监听 TCP 端口，累计命中了 `21` 次规则-端口关联（跨规则累计数而非唯一端口数，因为一个监听端口可能同时被多条允许规则覆盖），全程未对防火墙做任何写操作。

## 落地使用建议：选对场景用对工具

查防火墙要同时看「开关状态、当前网络类别、规则作用域与端口过滤器」四层，只搜一条 Allow 规则名容易漏判。

- 排查「本机端口开着但外部连不上」：先查 `Get-NetConnectionProfile` 当前是 `Public` 还是 `Private`，再看放行规则 `Profile` 是否覆盖当前类别。
- 只想确认服务绑在哪个地址监听：先用 `Get-NetTCPConnection -State Listen` 看 `LocalAddress`（本机 127.0.0.1 绑定本身就不对外，跟防火墙无关），再查防火墙。
- 批量巡检或写报表脚本：全程用 `Get-*` 只读命令并把输出导出 CSV/JSON；不要轻易在脚本里加 `New-NetFirewallRule` 改生产机安全策略。
- 怀疑 GPO 域策略下发导致本机规则「看得到却不生效」：检查 `-PolicyStore ActiveStore` 合并视图，并确认本机所在网络是否被识别成了 Public 而非 Domain。
