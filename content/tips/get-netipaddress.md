---
title: 'Get-NetIPAddress：看清 Windows 上一堆 IP 哪个才是本机局域网 IP'
slug: get-netipaddress
summary: 'Get-NetIPAddress 列出各网卡 IPv4 地址，区分真实 WLAN 网卡、WSL/虚拟机与代理虚拟网卡。'
category: network-security
tools: ['powershell']
toolVersion: 'PowerShell 5.1.26100 (Windows 11)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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
