---
title: 'Windows ping 用法，以及 ping 出 <1ms 延迟的异常原因'
slug: ping
summary: 'ping -n 指定次数查看丢包与延迟；若公网域名 ping 出 <1ms 且 TTL=128，多半开了代理。'
category: network-security
tools: ['powershell']
toolVersion: 'Windows 11 内置 ping.exe'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['network', 'troubleshooting']
---

`ping` 是排查网络通不通最基础的工具，但很多人以为 ping 不通就是断网、ping 延迟 1ms 就是网络极好。在 Windows 和开发环境里，`ping` 的输出里藏着两个特别容易误判的信号。

## Windows 下 ping 的常用参数

Windows 自带的是 `ping.exe`（注意和 Linux `ping` 默认参数**不一样**：Linux `ping` 默认一直发包直到按 `Ctrl+C`，Windows `ping` 默认只发 4 个包自动停止）：

```powershell
# 指定发送 10 个包（-n 是 number 的缩写，不是 Linux 的 -c）
ping -n 10 devtips.cn

# 只发 3 个包快速测一下
ping -n 3 devtips.cn

# 指定包大小为 1400 字节（用于排查 MTU 分片问题，-l 指定长度）
ping -n 4 -l 1400 devtips.cn

# 禁止 IP 反查域名，减少输出干扰和等待时间
ping -n 3 -a devtips.cn
```

`ping` 结果末尾的统计信息看三个数字就够了：**已发送（已发送 = ）**、**丢失率（% 丢失）**、**最短/最长/平均往返时间**。丢包率 0% 且平均延迟稳定，说明 ICMP 回显链路畅通。

## 实测现象：公网域名 ping 出 `<1ms` 与 `TTL=128` 是怎么回事？

在本机对公网 CDN 上的真实域名 `devtips.cn` 执行 `ping -n 3 devtips.cn`（`-n 3` 表示只发 3 个数据包后自动停止），终端真实输出如下：

```bash
ping -n 3 devtips.cn
```

```text
Pinging devtips.cn [198.18.1.66] with 32 bytes of data:
Reply from 198.18.1.66: bytes=32 time<1ms TTL=128
Reply from 198.18.1.66: bytes=32 time<1ms TTL=128
Reply from 198.18.1.66: bytes=32 time=1ms TTL=128

Ping statistics for 198.18.1.66:
    Packets: Sent = 3, Received = 3, Lost = 0 (0% loss),
Approximate round trip times in milli-seconds:
    Minimum = 0ms, Maximum = 1ms, Average = 0ms
```

![Windows ping 用法，以及 ping 出 <1ms 延迟的异常原因 终端实测输出截图](/images/ping-output.png)

按常理一个公网网站在国内的 ping 延迟应该是 20–60ms 甚至更高，但这里却出现了三个反常信号：

1. **解析出来的 IP 是 `198.18.1.66`**：`198.18.0.0/15` 是 RFC 2544 划给网络基准测试保留的网段，公网路由器不会转发这个网段的流量，它是代理软件（如 Clash / Mihomo）专用的 **Fake-IP 地址池**；
2. **延迟只有 `time<1ms`（平均 0–1ms）**：因为 ping 的目标其实是你本机代理虚拟网卡（本机代理接口 IP 是 `198.18.0.1`）上的假地址，数据包根本没出网卡，全在本机内部回显；
3. **TTL 固定为 `128`**：普通跨公网服务器回包的 TTL 经过路由跳数衰减后通常是一百零几或几十，Windows 本机回环式响应的特征就是初始 TTL 128 不变。

如果你在自己电脑上 ping 任何公网域名都得到类似「`<1ms` + `TTL=128` + `198.18.x.x` 地址」的输出，**不用怀疑宽带速度飞快，先检查是不是开了代理 TUN 模式 / Fake-IP 模式**——在 Fake-IP 模式下 ping 公网域名基本测不出真实外网链路延迟。同理，`nslookup 域名` 查出 `198.18.x.x` 也是这个原因（见本站 [nslookup 查询与 Fake-IP 解析观察](/tips/nslookup/)）。

想要测真实公网延迟和丢包，有两种办法：

- 直接在非代理网络环境（或临时在代理面板关闭 TUN/增强模式后）ping 目标域名；
- 或者直接 ping 目标服务器的**真实公网 IP**（绕过域名 Fake-IP 映射，前提是没有针对 IP 全段接管的路由规则干扰）。 ping 真实 IP 时留意 TTL（跨公网常见 `50`~`118` 等衰减值）和几毫秒到几十毫秒的真实物理往返时间。

最后提醒一个排障常识：**ping 不通不等于网站挂了**。很多云服务器默认在安全组里禁掉 ICMP 协议（防火墙只允许 80/443），ping 100% 丢包但网站访问完全正常。所以判断网站死活，ping 只做辅助参考，真正可靠的是测 TCP 端口连通性（用本站的 [Test-NetConnection 测端口教程](/tips/test-netconnection/)）或 HTTP 请求状态码。

## 关掉 Fake-IP 干扰测真实延迟的方法

如果你就是想测本机到真实公网服务器的 ICMP 延迟和丢包率：

- **方法一：直接用目标的真实公网 IP 来 ping**（让代理的域名 Fake-IP 规则绕过去；不过若代理按 IP 全接管 TUN 路由，ping 公网真实 IP 也可能走代理出口或仍被本地代理响应，需结合关闭 TUN 模式确认）；
- **方法二（最准确）**：临时在代理面板里关闭 **TUN 模式 / 增强模式**，或在系统网络设置里暂停代理后重新 ping——ping 出来的 IP 会是真实运营商/云厂商的公网 IP 段，TTL 通常是 `100~120` 左右（跨网路由跳数衰减后的值）且延迟是几毫秒到几十毫秒的真实物理距离延迟。

## ping 不通 ≠ 网站挂了的常识

除了代理干扰外，排查服务器故障时请记住：**很多云服务器安全组和公网防火墙默认禁用了 ICMP Echo 协议（ping）**，即使网站 HTTPS 服务正常对外提供，ping 也会 100% 丢包。因此判断一个网站/接口死活，ping 只能作辅助参考，真正可靠的是测 **TCP 端口连通性**或 **HTTP 请求状态码**——具体做法可以看本站用 [Test-NetConnection 测 TCP 端口](/tips/test-netconnection/)，以及用 [curl 检查响应头与状态](/tips/curl-response-headers/)。
