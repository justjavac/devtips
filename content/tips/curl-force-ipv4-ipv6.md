---
title: 'curl -4 与 -6 强制 IPv4 / IPv6 测试：定位双栈网络兼容问题'
slug: curl-force-ipv4-ipv6
summary: 'curl -4 强制走 IPv4、-6 强制走 IPv6，分开测试快速定位双栈故障。'
category: network-security
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows, Schannel)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
tags: ['curl', 'network']
---
家里的宽带/公司网络同时有 IPv4 和 IPv6（双栈网络），但某个网站或 API 有时打开飞快、有时卡十几秒才打开——这种「时快时慢、偶发超时」的问题，十有八九跟 **IPv6 解析到了地址但链路不通，客户端先尝试 IPv6 等超时后才回退到 IPv4** 有关。

`curl` 提供了两个专门拆解双栈问题的开关：`-4`（`--ipv4`，强制只用 IPv4 解析和连接）和 `-6`（`--ipv6`，强制只用 IPv6）。把它们拆开分别跑一次，问题出在 IPv4 还是 IPv6 上立刻水落石出。

## 两条测试命令

```bash
# 强制 IPv4：只查询 DNS 的 A 记录，只建立 IPv4 连接
curl.exe -4 -sS -o NUL -w "HTTP %{http_code}, remote_ip=%{remote_ip}, time=%{time_total}s" https://example.com

# 强制 IPv6：只查询 DNS 的 AAAA 记录，只建立 IPv6 连接
curl.exe -6 -sS -o NUL -w "HTTP %{http_code}, remote_ip=%{remote_ip}" https://example.com
```

命令要点说明：

- **`-4` 与 `-6`**：不只是连接时过滤，而是**连 DNS 查询阶段就只查对应协议族的记录**（`-4` 只查 A 记录、`-6` 只查 AAAA 记录）；
- **`remote_ip=%{remote_ip}`**：让 `-w` 打印出这次实际连上的远端 IP 地址（可直观确认它确实是 IPv4 点分十进制还是 IPv6 冒号十六进制格式）；
- **`--max-time 5` 建议加上**：测 IPv6 时如果链路是「黑洞」（包发出去有去无回），不加超时要等系统 TCP 重试几十秒，加 `--max-time 5` 最多 5 秒就出结论。

## 本机实测结果：IPv4 正常 200，IPv6 失败退出码 6

在本机当前网络环境下，我们分别对 `devtips.cn` 强制 `-4`、对 `www.cloudflare.com` 强制 `-6` 执行测试，真实结果如下：

```bash
curl.exe -4 -sS -o NUL -w "HTTP %{http_code}, remote_ip=%{remote_ip}" https://devtips.cn
```

```text
HTTP 200, remote_ip=198.18.0.200
```

```bash
curl.exe -6 -sS -o NUL -w "HTTP %{http_code}" https://www.cloudflare.com
```

```text
HTTP 000curl: (6) Could not resolve host: www.cloudflare.com
[退出码 = 6：本机当前环境无法解析/连接 IPv6]
```

![curl -4 与 -6 强制 IPv4 / IPv6 测试：定位双栈网络兼容问题 终端实测输出截图](/images/curl-force-ipv4-ipv6-output.png)

## 读结果：怎么根据报错和退出码判断问题

**IPv4 测试**（对照上方实测代码块的第一组结果）正常返回了 `HTTP 200` 并打印了远端 IP。注意这里 `remote_ip` 显示为 `198.18` 开头的地址——因为本机开着代理 TUN 的 Fake-IP 模式，域名 IPv4 解析被映射到了代理的假 IP 池（`198.18.x.x` 网段），再由本地代理出口转发（Fake-IP 识别原理见本站 [ping 出 `<1ms` 延迟的原因分析](/tips/ping/)）。这说明流量在本机侧确实是以 **IPv4** 协议交给了虚拟网卡处理，`-4` 强制 IPv4 生效。

**IPv6 测试**返回了非零结果：

- `-w` 里打印的 `HTTP` 状态码为 **`000`**（curl 惯例：`000` 表示**根本没有收到 HTTP 响应**，不是服务器的 HTTP 状态码！）；
- 报错信息：`curl: (6) Could not resolve host: www.cloudflare.com`；
- **退出码 = `6`**。

这里的退出码 `6` 很关键，它告诉我们失败发生在**第几层**：

| 退出码 | 报错关键词 | 失败发生在哪一层 | 对 `-6` 测试代表什么 |
|---|---|---|---|
| `6`（本次实测） | `Could not resolve host` | **DNS 解析阶段** | 没拿到可用的 IPv6（AAAA）地址（当前 DNS/代理未提供 AAAA 解析，或本机禁用了 IPv6 解析），连 TCP 都没开始建 |
| `7` | `Failed to connect` / `Couldn't connect` | **TCP 连接建立阶段** | 解析到了 IPv6 地址，但 443 端口连不上（常见纯内网无 IPv6 出口、运营商 v6 路由不通或防火墙拦截） |
| `28` | `Operation timed out` | **连接或响应超时** | 典型「IPv6 黑洞路由」：SYN 包发出去石沉大海没人回，等满超时时间才放弃 |

### 为什么浏览器和 curl 默认表现有时不一样？

现代浏览器（Chrome、Edge、Firefox）和较新版本的 curl 支持 **Happy Eyeballs（快乐眼球）算法**：它会**同时（或间隔极短地先后）发起 IPv4 和 IPv6 连接**，哪条先通就用哪条，并在 IPv6 失败时迅速回退 IPv4。但有些第三方老客户端、脚本库（例如某些 Python HTTP 库配置或旧版客户端）是**串行先 v6 后 v4**：先拿 IPv6 傻等超时，再换 IPv4——这就是用户感知「每次都要卡 10 秒才打开」的典型原因。用 `curl -4` 和 `curl -6` 拆开测，正是定位这类客户端双栈逻辑 bug 最干净的手段。

## 临时强制让其他工具走 IPv4

- **单次 curl 测试**：在命令里加 `-4` 即可（如 `curl -4 https://...`）；
- **如果确认本机 IPv6 解析经常引发问题**：不要随意在注册表或网卡设置里一刀切禁用 IPv6（会影响系统组件和局域网发现协议）；优先在出问题的那个具体应用里配置「Prefer IPv4」选项（例如很多代理客户端设置里就有「优先使用 IPv4」或「IPv6 路由开关」），只针对有问题的场景处理。
