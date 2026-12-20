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

## 本机实测输出

在本机（Windows 11，已开启代理软件 Mihomo 的 TUN/Fake-IP 模式）执行上面三组查询，真实输出如下：

**查询 `devtips.cn`（默认 DNS）：**
```text
服务器:  UnKnown
Address:  198.18.0.2

名称:    devtips.cn
Address:  198.18.1.66
```

**查询 `qq.com` 的 MX 邮件记录：**
```text
qq.com	MX preference = 30, mail exchanger = mx1.qq.com
qq.com	MX preference = 20, mail exchanger = mx2.qq.com
qq.com	MX preference = 10, mail exchanger = mx3.qq.com
```

**指定阿里 DNS `223.5.5.5` 查 `github.com`：**
```text
服务器:  public1.alidns.com
Address:  223.5.5.5

名称:    github.com
Address:  198.18.0.9
```

这组真实输出有两个非常值得注意的细节，正好是代理 DNS 排障的经典案例：

1. **默认查询显示 `Address: 198.18.1.66`，指定 `223.5.5.5` 后查 `github.com` 也返回 `198.18.0.9`（还是 `198.18.x.x` 假 IP）**：
   - `198.18.0.0/15` 段是代理 Fake-IP 保留段。即使你在命令里指定了远端 DNS `223.5.5.5`，你本机的 TUN 虚拟网卡（拦截所有 UDP 53 端口出站 DNS 流量）会在网络层把发往 `223.5.5.5:53` 的请求**截胡接管**，依然交给你本机代理进程回答假 IP！
   - 这就是为什么本机默认 DNS 显示 `服务器: UnKnown / Address: 198.18.0.2`（代理虚拟网关），而 `nslookup` 默认输出中 `198.18.1.66` 根本不是 `devtips.cn` 的真实服务器 IP。
2. **但查询 MX 邮件记录时返回的是真实记录（`mx1.qq.com`、`mx2.qq.com`、`mx3.qq.com`）**：
   - 因为代理 Fake-IP 机制只对需要走代理建连的 **A/AAAA 地址记录**伪造 IP，不会篡改邮件交换（MX）这类非直接 TCP 连接的元数据记录。

## 交互模式与非交互模式的区别

`nslookup` 有两种用法：上面这种把参数一次写完叫**非交互模式**（适合脚本里调用）；直接在终端输入不带参数的 `nslookup` 回车会进入 `>` 提示符的交互模式，可以连续输入 `set type=MX`、`server 223.5.5.5` 再敲域名连续查多个记录。写批处理脚本自动化处理时建议用非交互模式配合输出解析，避免卡在交互提示符上。

另外提醒：`nslookup` 是直接向 DNS 服务器发查询，而应用程序（浏览器、`ping`、`curl`）在 Windows 上通常走系统 DNS 解析器（`getaddrinfo`），两者行为有时不同（比如 `nslookup` 不读系统 hosts 文件，而应用程序会读 hosts 文件！）。如果 `nslookup` 正常但 `ping` 解析错，先检查 **hosts 文件**（`C:\Windows\System32\drivers\etc\hosts`）里有没有旧记录覆盖。
