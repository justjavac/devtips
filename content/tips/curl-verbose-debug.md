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

## 本机真实 `curl -v` 输出逐段解读

本机 curl 版本为 `8.23.0 (Windows) libcurl/8.23.0 Schannel`，执行：

```bash
curl -v --max-time 10 -o NUL https://devtips.cn
```

抓出的 `*` 与 `<` 真实日志行如下：

```text
* Host devtips.cn:443 was resolved.
* IPv6: (none)
* IPv4: 198.18.1.66
*   Trying 198.18.1.66:443...
* schannel: disabled automatic use of client certificate
* ALPN: curl offers http/1.1
* ALPN: server accepted http/1.1
* Established connection to devtips.cn (198.18.1.66 port 443) from 198.18.0.1 port 1689 
* Request completely sent off
* schannel: remote party requests renegotiation
* schannel: renegotiating SSL/TLS connection
* schannel: SSL/TLS connection renegotiated
< HTTP/1.1 200 OK
* Connection #0 to host devtips.cn:443 left intact
```

我们顺着这几行真实日志看里面包含的三个排障信号：

### 信号 1：域名到底被解析成了哪个 IP

前两行写得很清楚：`Host devtips.cn:443 was resolved.` → `IPv4: 198.18.1.66`，下一行 `Trying 198.18.1.66:443...` 表示 curl 正尝试往这个 IP 发起 TCP 连接。

如果这里显示的 IP 是你**意料之外的旧服务器 IP**（比如刚迁移完 DNS 还指着老机器），问题出在 DNS 缓存或 hosts 覆盖；在本机案例中显示 `198.18.1.66`（`198.18.x.x` 保留段），则是因为本机代理 TUN Fake-IP 接管了解析（原理与辨别方法见本站 [ping 出 `<1ms` 延迟的原因分析](/tips/ping/)），流量实际被本地代理出口转发。

### 信号 2：ALPN 协商出的 HTTP 协议版本

看这两行：

```text
* ALPN: curl offers http/1.1
* ALPN: server accepted http/1.1
```

`ALPN`（应用层协议协商）是在 TLS 握手时双方商量「接下来用 HTTP/2 还是 HTTP/1.1 说话」的机制。本机 curl 输出 `offers http/1.1` 是因为当前这个 curl 是命令行显式参数组合下的默认 HTTP/1.1（或编译选项），服务端也接受了 `http/1.1`。如果你发现本机 curl 编译带 nghttp2、对端网站号称支持 HTTP/2 却协商成 `http/1.1`，在这里一眼就能发现协商没谈拢。

### 信号 3：Schannel 的日志与 OpenSSL 不一样

如果你是 Windows 自带 curl 用户，这里出现的是 **`schannel:`** 而不是网上教程里常见的 `SSL connection using TLSv1.3 / TLS_AES_256_GCM_SHA384` 和 `subject: CN=...` 证书字段。

原因：**Windows 版 `curl.exe` 使用的是微软操作系统内置的 Schannel 安全库（安全通道）**，而 Linux / macOS 通常用 OpenSSL / LibreSSL。Schannel 有自己的日志格式（比如上面出现的 `schannel: disabled automatic use of client certificate`，意思是默认不主动加载客户端双向认证证书，除非你手动用 `--cert` 指定），**并不逐行打印证书的 subject 和 issuer 文本**。

- 想看证书有效期、颁发者字段，用本站介绍的 PowerShell `SslStream` 原生脚本即可拿到完整字段；
- 想看请求与响应的 HTTP 头，找 `<` 开头的行即可（上面 `< HTTP/1.1 200 OK` 表示最终响应状态码 200）；
- 看最后的 `* Connection #0 to host ... left intact`：说明 TCP 连接没有被立即粗暴关闭，而是保持在了连接池里可复用（Keep-Alive），属于正常结束状态。

## 常用相关选项

- **`--trace-time` 加 `-v`**：给 `-v` 的每一行日志前面加上精确到微秒的时间戳（例如 `[12:07:43.123456]`），适合精确定位到底是「连接卡了 3 秒」还是「服务端处理请求卡了 3 秒」：
  ```bash
  curl -v --trace-time https://devtips.cn -o NUL 2>&1 | more
  ```
- **`-vv` 或 `--trace-ascii`**：`-v` 只显示头不显示收发数据正文；如果你在排查 POST body 格式（比如确认自己发的 JSON 字节有没有乱码），用 `--trace-ascii trace.txt` 把收发的原始数据块（含 body 预览）记录到文件里检查（**注意：这个文件会记录 Cookie 和 Token 等敏感头内容，排查完及时删除**）。
- **把输出保存到日志文件**：在 PowerShell 中想保存完整 `-v` 诊断结果给同事看，写 `curl.exe -v https://example.com -o NUL 2> curl-debug.log` 即可（注意只用 Windows 原生 `curl.exe` 避免 PowerShell 的 curl 别名把 stderr 变成错误记录对象）。
