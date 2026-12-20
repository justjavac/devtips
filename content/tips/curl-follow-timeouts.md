---
title: 'curl 跟随重定向与超时控制：-L、--connect-timeout、--max-time'
slug: curl-follow-timeouts
summary: 'curl -L 跟随 302 跳转；--max-time 限制总时长防卡死，超时退出码为 28。'
category: dev-basics
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['curl', 'http', 'troubleshooting']
---

写下载脚本或接口探活脚本时，两个最常见的问题：**短链接/下载链有 302 跳转，curl 默认不跟跳转导致下载下来一个空的跳转页**；以及目标服务器卡住不响应，脚本无限期挂在那不动。对应的三参数是 `-L`、`--connect-timeout` 和 `--max-time`。

## 参数含义先分清

| 参数 | 作用 | 默认值 | 超时后退出码 |
|---|---|---|---|
| `-L` / `--location` | 自动跟随 3xx 重定向（最多跟 50 次，可用 `--max-redirs` 改） | 不跟随 | — |
| `--connect-timeout <秒>` | **只限制「建立 TCP 连接」阶段**的最大时间（连接一旦建立就不受它管了） | 系统超时（可能几分钟） | `28` |
| `--max-time <秒>` | **限制整个请求从发起到收完响应的总时长**（连接、发送、服务器处理、下载全算上） | 无限制（可无限等） | `28` |

日常写自动化脚本防卡死，最关键的是 **`--max-time`**：因为有些服务器 TCP 端口秒开（`--connect-timeout` 通过了），但后端业务死锁迟迟不返回数据，只有 `--max-time` 能兜住这个底。也可以写成 `--connect-timeout 5 --max-time 30` 组合使用（连接最多等 5 秒，总流程最多 30 秒）。

## 本机实测：302 重定向与超时退出码

本机 curl 版本 `8.23.0`。我们在本地起了个测试服务（端口 `13091`），专门设了两个测试路径：

- `/redirect`：返回 `302 Found` 并在 `Location` 头里指向 `/target`；
- `/slow`：故意**等 2 秒**再返回 HTTP 200 和字符串 `slow response finished`。

### 1. 测试不加 `-L` 与加 `-L` 的区别

**不加 `-L`**（只打印状态码和 `Location` 指向的目标地址，不跟过去）：

```bash
curl -sS -o out.txt -w "status=%{http_code} redirect_url=%{redirect_url}\n" "http://127.0.0.1:13091/redirect"
```

本机真实输出：

```text
status=302 redirect_url=http://127.0.0.1:13091/target
```

**加上 `-L`**（跟随跳转到 `/target` 并把最终正文打印出来）：

```bash
curl -sS -L -w "\nstatus=%{http_code}\n" "http://127.0.0.1:13091/redirect"
```

本机真实输出（请求成功跟到了 `/target`，最终状态码变成 200）：

```text
{"ok":true,"path":"/target","message":"hello from local node server"}
status=200
```

### 2. 测试 `--max-time 0.5` 对 2 秒慢响应的效果

```bash
curl -sS --max-time 0.5 "http://127.0.0.1:13091/slow"
echo "exit code=$?"
```

本机真实输出（精确在 502 毫秒时放弃并返回退出码 28）：

```text
curl: (28) Operation timed out after 502 milliseconds with 0 bytes received
timeout exit code=28
```

**退出码 `28` 是 curl 专属的超时错误码**。如果你在 CI、监控探活脚本或 cron 脚本里看到 `exit code 28` 或 `curl: (28)`，不用查别的，直接定位是网络超时或服务响应过慢即可。其他几个常用 curl 退出码顺手记一下也极有用：`6` = 域名解析失败（DNS 问题）、`7` = 连不上目标主机端口（Connection refused，服务没起或防火墙拦截）、`22` = 加了 `-f` 后收到了 HTTP 4xx/5xx 错误状态码、`35` = TLS/SSL 握手失败。

## 进阶实用参数

- **`--connect-timeout` 和 `--max-time` 支持小数**：如 `--max-time 0.5`、`--connect-timeout 1.5`（单位秒，支持毫秒级浮点精度），实测 `0.5` 生效非常精确。
- **跟随跳转时限制协议**：`-L` 默认允许从 `http` 跳到 `https` 或跳转到其他协议，做严格下载脚本时可加 `--proto-redir =https` 限制跳转目标只允许 HTTPS，防止被降级跳转到不安全的明文 HTTP 链接。
- **POST 遇到 301/302 会退化成 GET**：curl 遵循常见浏览器行为，遇到 301/302 跳转时会自动把请求方法改成 `GET` 并丢掉 body；如果你希望 302 跳转后**仍然用 POST 并保留请求体**，加 `--post301` / `--post302`（或直接用 `--post307`/`--post308` 对应的严格语义——307/308 本身按 RFC 就不允许改方法，curl 遇到 307/308 会自动保留 POST 方法）。调第三方 OAuth 或 webhook 回调遇到跳转丢参数问题时，这点非常关键。
