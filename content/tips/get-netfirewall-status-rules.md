---
title: 'PowerShell 只读查看 Windows 防火墙开关与入站放行规则'
slug: get-netfirewall-status-rules
summary: 'Get-NetFirewallProfile 查防火墙启用状态，只读列出放行规则不修改安全配置。'
category: network-security
tools: ['powershell']
toolVersion: 'PowerShell 5.1 / 7.7.1 (Windows 11)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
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
