---
title: 'nslookup 查 DNS 记录：A、MX 记录与指定 DNS 服务器查询'
slug: nslookup
summary: 'nslookup 查域名解析与 MX 记录，末尾加 DNS 服务器地址可绕过本机默认 DNS 对比排查。'
category: network-security
tools: []
toolVersion: 'Windows 11 内置 nslookup.exe'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['network']
---

网站打不开时，想知道「是 DNS 没解析出来 IP，还是解析出来的 IP 连不上」，第一道工序就是 `nslookup`（Name Server Lookup）。Windows、macOS、Linux 全都自带，不需要安装任何软件。

## 三种最常用的查询姿势

### 1. 查询域名 A 记录（默认）

```powershell
nslookup devtips.cn
```

不加第二个参数时，使用**系统当前配置的默认 DNS 服务器**查询该域名的 IPv4 地址（A 记录）。想直接查 IPv6 地址用 `-type=AAAA`。

### 2. 查询其他类型记录（如邮件 MX 记录）

```powershell
nslookup -type=MX qq.com
nslookup -type=NS example.com
nslookup -type=CNAME www.example.com
```

`-type=` 指定查询的记录类型：`A`（IPv4）、`AAAA`（IPv6）、`MX`（邮件交换服务器）、`NS`（权威域名服务器）、`CNAME`（别名记录）、`TXT`（文本记录，域名所有权验证常查它）。

### 3. 指定某台 DNS 服务器查询（绕开本机默认 DNS 对比结果）

在域名后面加上 DNS 服务器的 IP 地址（这是分隔参数，用空格，不要写成 `dns=...`）：

```powershell
# 用阿里公共 DNS（223.5.5.5）查询 github.com，跳过本机默认 DNS
nslookup github.com 223.5.5.5
```

这个对比手法在排障时极其有用：**如果默认 `nslookup 域名` 解析失败或解析出奇怪的 IP，而指定 `223.5.5.5`（阿里 DNS）或 `119.29.29.29`（腾讯 DNSPod）能解析出正常公网 IP**，那说明你的网络本身是通的，问题出在**本机/路由器的默认 DNS 配置错误或污染**上；反之如果两台 DNS 服务器查出来都不一样且和权威预期不符，则要排查是否本地有代理接管了 DNS。

## 实测记录：MX 邮件记录的优先级数值越小越优先

用 `nslookup -type=MX` 查询 `qq.com` 的邮件交换记录。输出里除了邮件服务器域名，每条记录前面还带一个 `MX preference` 数值——理解这个数值的方向对配置邮箱域名解析很关键。

```bash
nslookup -type=MX qq.com
```

```text
Server:  UnKnown
Address:  198.18.0.2

qq.com	MX preference = 30, mail exchanger = mx1.qq.com
qq.com	MX preference = 20, mail exchanger = mx2.qq.com
qq.com	MX preference = 10, mail exchanger = mx3.qq.com
```

![nslookup 查 DNS 记录：A、MX 记录与指定 DNS 服务器查询 终端实测输出截图](/images/nslookup-output.png)

把查到的三条记录按 preference 从小到大排一下就很清楚：

| 邮件交换服务器 | MX preference 数值 | 邮件投递顺序 |
|---|---|---|
| `mx3.qq.com` | **10**（数值最小） | 发件方**第一优先**尝试投递的服务器 |
| `mx2.qq.com` | 20（中等） | 第一台不可达时的备用选择 |
| `mx1.qq.com` | 30（数值最大） | 前两台都不通时的后备选择 |

**记住规律：MX 记录和端口权重不一样，它的 `preference` 是数值越小优先级越高**。企业在配置主备邮局或防垃圾邮件网关时，通常把主邮局 MX 值设小（如 10），备用线路设大（如 20），让外部发件人优先打主线路。

再看输出顶部的 `Server: UnKnown` 与 `Address: 198.18.0.2`：这是本机默认 DNS 服务器的标识，在这个环境里它解析到的是本机代理虚拟 DNS 地址（`198.18.0.2`，Fake-IP 所在网段）。这解释了为什么前面直接查 A 记录会拿到 `198.18.x.x` 的假 IP，而查 MX 记录拿到的是真实邮件服务器域名。如果你排查「为什么 A 记录 IP 变了」，用 `nslookup 域名 223.5.5.5` 对比指定 DNS 的输出能快速看出是本地 DNS 缓存还是代理接管导致（Fake-IP 网段 `198.18.x.x` 与 `<1ms` ping 延迟的关系见本站 [ping 异常延迟的成因分析](/tips/ping/)）。

## 交互模式与非交互模式的区别

`nslookup` 有两种用法：上面这种把参数一次写完叫**非交互模式**（适合脚本里调用）；直接在终端输入不带参数的 `nslookup` 回车会进入 `>` 提示符的交互模式，可以连续输入 `set type=MX`、`server 223.5.5.5` 再敲域名连续查多个记录。写批处理脚本自动化处理时建议用非交互模式配合输出解析，避免卡在交互提示符上。

另外提醒：`nslookup` 是直接向 DNS 服务器发查询，而应用程序（浏览器、`ping`、`curl`）在 Windows 上通常走系统 DNS 解析器（`getaddrinfo`），两者行为有时不同（比如 `nslookup` 不读系统 hosts 文件，而应用程序会读 hosts 文件！）。如果 `nslookup` 正常但 `ping` 解析错，先检查 **hosts 文件**（`C:\Windows\System32\drivers\etc\hosts`）里有没有旧记录覆盖。
