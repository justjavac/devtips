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

## 本机实测：公网域名 ping 出 `<1ms` 与 `TTL=128` 是怎么回事？

在本机执行 `ping -n 3 devtips.cn`（`devtips.cn` 是一台托管在公网 CDN 上的真实网站），你猜平均延迟是多少？本机真实输出如下：

```text
正在 Ping devtips.cn [198.18.1.66] 具有 32 字节的数据:
来自 198.18.1.66 的回复: 字节=32 时间<1ms TTL=128
来自 198.18.1.66 的回复: 字节=32 时间<1ms TTL=128
来自 198.18.1.66 的回复: 字节=32 时间<1ms TTL=128

198.18.1.66 的 Ping 统计信息:
    数据包: 已发送 = 3，已接收 = 3，丢失 = 0 (0% 丢失)，
往返行程的估计时间(以毫秒为单位):
    最短 = 0ms，最长 = 0ms，平均 = 0ms
```

一个公网网站的 ping 延迟居然是 **`0ms` / `<1ms`**、`TTL` 是 **`128`**（Windows 本机回环特征的 TTL），解析出的 IP 是 **`198.18.1.66`**——这是因为**本机开启了代理工具（Clash / Mihomo 等）的 TUN / Fake-IP 模式**：

1. **`198.18.0.0/15` 是保留给网络基准测试的网段（RFC 2544）**，公网路由不可达，代理软件拿这个网段做「假 IP 池（Fake-IP）」：当你访问任何域名时，它立刻抢答给你一个 `198.18.x.x` 的假地址，把流量骗进本机虚拟网卡（本机接口 IP 就是 `198.18.0.1`），再由代理进程去连接真实目标。
2. 所以 `ping` 这些假 IP 时，**实际上 ping 到的是你本机的代理虚拟网卡**，而不是远端服务器！因此延迟永远是 `<1ms`、TTL 是本机式的 `128`。
3. 同理，在 Fake-IP 模式下看到「所有网站延迟都是 0ms」，**并不代表你家的宽带网速快**，它完全不能用来评估公网链路延迟。

## 关掉 Fake-IP 干扰测真实延迟的方法

如果你就是想测本机到真实公网服务器的 ICMP 延迟和丢包率：

- **方法一：直接用目标的真实公网 IP 来 ping**（让代理的域名 Fake-IP 规则绕过去；不过若代理按 IP 全接管 TUN 路由，ping 公网真实 IP 也可能走代理出口或仍被本地代理响应，需结合关闭 TUN 模式确认）；
- **方法二（最准确）**：临时在代理面板里关闭 **TUN 模式 / 增强模式**，或在系统网络设置里暂停代理后重新 ping——ping 出来的 IP 会是真实运营商/云厂商的公网 IP 段，TTL 通常是 `100~120` 左右（跨网路由跳数衰减后的值）且延迟是几毫秒到几十毫秒的真实物理距离延迟。

## ping 不通 ≠ 网站挂了的常识

除了代理干扰外，排查服务器故障时请记住：**很多云服务器安全组和公网防火墙默认禁用了 ICMP Echo 协议（ping）**，即使网站 HTTPS 服务正常对外提供，ping 也会 100% 丢包。因此判断一个网站/接口死活，ping 只能作辅助参考，真正可靠的是测 **TCP 端口连通性**或 **HTTP 请求状态码**——具体做法可以看本站用 [Test-NetConnection 测 TCP 端口](/tips/test-netconnection/)，以及用 [curl 检查响应头与状态](/tips/curl-response-headers/)。
