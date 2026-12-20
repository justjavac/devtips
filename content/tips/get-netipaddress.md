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

## 本机真实输出示例与逐行解读

本机执行第一条命令（过滤掉链路本地自动分配的 `169.254.x.x` 无网络地址）后的真实结果：

```text
InterfaceAlias                     IPAddress     PrefixLength
--------------                     ---------     ------------
vEthernet (WSL (Hyper-V firewall)) 172.20.0.1              20
WLAN                               192.168.1.104           24
Mihomo                             198.18.0.1              30
Loopback Pseudo-Interface 1        127.0.0.1                8
```

这张表里恰好集齐了开发机上最典型的四种「IP」，挨个认识它们：

1. **`InterfaceAlias` 是 `WLAN` 的 `192.168.1.104`**：这是本机 **Wi-Fi 无线网卡** 从路由器 DHCP 拿到的真实局域网 IP，子网掩码长度（PrefixLength）`24` 即常见掩码 `255.255.255.0`（也就是同网段地址范围 `192.168.1.1` ~ `192.168.1.254`）。**给同连一个 Wi-Fi 的手机、同事电脑分享你的本地服务时，就报这个地址。**（如果插网线用，对应的一般叫 `以太网` / `Ethernet`。）
2. **`vEthernet (WSL ...)` 的 `172.20.0.1`**：这是 Windows 为 WSL 2 虚拟机创建的 Hyper-V 虚拟交换机网卡地址。`172.20.0.1` 是 **Windows 宿主机在这张虚拟网段里的网关地址**，而 WSL 里的 Ubuntu 实例拿的是同网段的另一个地址（比如 `172.20.0.x` 别的数字）。别人连这个 IP 连不到你的 Windows 本地服务（除非你专门做了端口转发），你自己的 WSL 虚拟机也不是直接拿它当 IP 的。
3. **`Mihomo` 网卡的 `198.18.0.1`**：这是本机运行的代理软件 TUN 模式创建的虚拟网卡（`198.18.0.0/15` 网段），专门用来截获流量，**完全不是对外真实 IP**。
4. **`Loopback` 的 `127.0.0.1`**：本机回环地址，所有电脑都有，只能自己访问自己，发给局域网内任何人都没有意义。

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
