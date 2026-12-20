---
title: 'curl -v 看懂 HTTPS 请求过程：连接、ALPN、schannel 与状态码'
slug: curl-verbose-debug
summary: 'curl -v 把 DNS、连接、TLS 握手、请求头和响应头分行打印，用 * > < 三种前缀读懂全流程。'
category: network-security
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows, Schannel)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['curl', 'network', 'troubleshooting']
---

接口报错或 HTTPS 握手失败时，别只盯着 curl 最后一行干巴巴的报错看。加上 `-v`（`--verbose`，短横线 v 小写）运行，curl 会把从域名解析到响应返回的**每一步内部状态**全部摊开在屏幕上，90% 的网络/协议层问题看这一屏就能定位。

## 先记住三种行首符号

`curl -v` 的输出文字很多，但只要按行首符号分类看，逻辑就非常清晰：

- **`*` 开头**：curl 自己的内部状态日志——DNS 解析到了哪些 IP、正在尝试连接哪个 IP 的哪个端口、TLS 握手协商、ALPN 协议选择等；
- **`>` 开头**：curl **实际发送给服务器**的请求行与请求头（比如 `> GET /api HTTP/2`、`> Host: ...`）；
- **`<` 开头**：curl **实际从服务器收到**的响应行与响应头（比如 `< HTTP/2 200`、`< content-type: application/json`）。

### 管道过滤时最容易踩的一个坑

**`-v` 的日志默认全部输出到 stderr（标准错误流），只有响应体正文输出到 stdout（标准输出流）！**

如果你在终端敲 `curl -v https://example.com | grep "< HTTP"` 结果什么也没筛出来，不是没输出，而是 stderr 根本没走管道！把错误流合并到标准输出就能正常过滤：bash 和 PowerShell 中写 `curl -v ... 2>&1`（或者直接把正文丢弃只看头：`curl -sS -D - -o NUL ...`）。

## 实测输出逐段解读（Windows Schannel 版）

在本机（curl 8.23.0，Windows 原生 Schannel 后端）执行 `curl.exe -v --max-time 10 -o NUL https://devtips.cn`（用 `2>&1` 把 stderr 的日志合并进来方便过滤），截取前 14 行 `*` 和 `<` 开头的信息如下图：

```bash
curl.exe -v --max-time 10 -o NUL https://devtips.cn 2>&1
```

```text
* Host devtips.cn:443 was resolved.
* IPv6: (none)
* IPv4: 198.18.1.66
*   Trying 198.18.1.66:443...
* schannel: disabled automatic use of client certificate
* ALPN: curl offers http/1.1
* ALPN: server accepted http/1.1
* Established connection to devtips.cn (198.18.1.66 port 443) from 198.18.0.1 port 10257 
* Request completely sent off
* schannel: remote party requests renegotiation
* schannel: renegotiating SSL/TLS connection
* schannel: SSL/TLS connection renegotiated
* schannel: remote party requests renegotiation
* schannel: renegotiating SSL/TLS connection
```

![curl -v 看懂 HTTPS 请求过程：连接、ALPN、schannel 与状态码 终端实测输出截图](/images/curl-verbose-debug-output.png)

顺着这几行日志看里面三个关键信号：

### 1. 域名实际被解析成了哪个 IP

前两行写得很清楚：`* Host devtips.cn:443 was resolved.` → `* IPv4: 198.18.1.66`，下一行 `*   Trying 198.18.1.66:443...` 就是 curl 正在尝试建立 TCP 连接的目标地址。如果这里显示的是旧服务器的 IP（比如刚迁移完 DNS 还没生效），问题就定位在 DNS 缓存或本地 hosts 覆盖；本机这个案例里显示 `198.18.1.66` 属于代理软件 Fake-IP 假 IP 段（原理与辨别方法见本站 [ping 出 `<1ms` 延迟的原因分析](/tips/ping/)），说明流量被本机 TUN 虚拟网卡接管了。

### 2. ALPN 协议协商结果

`* ALPN: curl offers http/1.1` 和 `* ALPN: server accepted http/1.1` 说明 TLS 握手时双方商量的 HTTP 应用层协议是 HTTP/1.1。如果你预期走 HTTP/2 却在这里看到协商成了 `http/1.1`，先检查 curl 编译时是否带 HTTP/2 支持（`curl --version` 输出的 Features 里有没有 `HTTP2`）以及请求 URL 或显式 `--http2` 参数。

### 3. 为什么 Windows curl 没有 `subject:` / `issuer:` 证书行

注意日志里反复出现的是 **`schannel:`** 前缀（例如 `schannel: disabled automatic use of client certificate`），而不是 Linux 教程里常见的 `subject: CN=...` 和 `SSL certificate verify ok`：

- **Windows 系统自带的 `curl.exe` 使用微软 Schannel 安全库**做 TLS，它的详细日志不打印 OpenSSL 那套证书字段文本（`schannel: disabled automatic use of client certificate` 只是告诉你没有启用客户端双向证书认证，属正常提示）；
- **`< HTTP/1.1 200 OK`** 开头的行才是服务器返回的真实 HTTP 响应头；
- 想看证书有效期、颁发机构 Subject、Issuer 等具体字段，在 Windows 上直接用本站的 [PowerShell 查 HTTPS 证书有效期脚本](/tips/ssl-cert-expiry-check/)即可拿到完整字段，不用额外安装 openssl。

最后别忘了管道过滤的小坑：`-v` 日志走 stderr，在 PowerShell 里直接管道给 `Select-String` 可能抓不到内容，加 `2>&1` 或者用 `curl.exe -v ... 2> debug.log` 保存到文件再分析最稳妥。

## 常用相关选项

- **`--trace-time` 加 `-v`**：给 `-v` 的每一行日志前面加上精确到微秒的时间戳（例如 `[12:07:43.123456]`），适合精确定位到底是「连接卡了 3 秒」还是「服务端处理请求卡了 3 秒」：
  ```bash
  curl -v --trace-time https://devtips.cn -o NUL 2>&1 | more
  ```
- **`-vv` 或 `--trace-ascii`**：`-v` 只显示头不显示收发数据正文；如果你在排查 POST body 格式（比如确认自己发的 JSON 字节有没有乱码），用 `--trace-ascii trace.txt` 把收发的原始数据块（含 body 预览）记录到文件里检查（**注意：这个文件会记录 Cookie 和 Token 等敏感头内容，排查完及时删除**）。
- **把输出保存到日志文件**：在 PowerShell 中想保存完整 `-v` 诊断结果给同事看，写 `curl.exe -v https://example.com -o NUL 2> curl-debug.log` 即可（注意只用 Windows 原生 `curl.exe` 避免 PowerShell 的 curl 别名把 stderr 变成错误记录对象）。
