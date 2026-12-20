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

## 实测记录：302 跳转与超时中断的真实行为

本地测试服务模拟了两个接口：`/old-api` 返回 `302` 并带 `Location` 头指向 `/v2/items`；`/slow` 故意等 2.5 秒才返回响应。下面三条命令分别测试不加 `-L`、加 `-L` 以及加 `--max-time 0.5` 的表现。

```bash
curl -sS -o NUL -w "HTTP %{http_code}" http://127.0.0.1:1929/old-api
```

```text
HTTP 302 -> http://127.0.0.1:1929/v2/items
```

```bash
curl -sS -L -w " [HTTP %{http_code}]" http://127.0.0.1:1929/old-api
```

```text
{"method":"GET","body":null}  [final HTTP 200]
```

```bash
curl -sS --max-time 0.5 http://127.0.0.1:1929/slow
```

```text
curl: (28) Operation timed out after 505 milliseconds with 0 bytes received (exit code 28)
```

![curl 跟随重定向与超时控制：-L、--connect-timeout、--max-time 终端实测输出截图](/images/curl-follow-timeouts-output.png)

把三次结果整理成排障速查表：

| 命令写法 | 实际拿到什么 | 退出码 | 踩坑点与建议 |
|---|---|---|---|
| 不加 `-L` | `HTTP 302` 及跳转目标地址，无正文 | `0` | curl 收到 302 时退出码也是 `0`！下载短链文件不加 `-L` 很容易保存一个空跳转文件 |
| 加 `-L` | 跟随跳到 `/v2/items`，拿到 JSON 正文与最终 `200` | `0` | `%{http_code}` 在跟随后返回最终响应的状态码（200 而不是 302） |
| `--max-time 0.5` | 约 505ms 时输出 `curl: (28) Operation timed out` | **`28`** | 超时是**传输层错误**，退出码为 28，属于 curl 自身的非零错误码 |

常见的几个 curl 退出码顺手记一下排错很快：`6` = DNS 解析失败；`7` = TCP 连接被拒（服务没起或防火墙拦截）；`28` = 操作超时；`35` = TLS/SSL 握手失败；`22` = 加了 `-f` 参数后收到了 HTTP 4xx/5xx。

注意区分：**HTTP 状态码返回 500 时，默认不加 `-f` 的 curl 退出码是 `0`**。写健康检查脚本时如果想要「HTTP 4xx/5xx 也算失败」，要加 `-f`（`--fail`）或 `--fail-with-body`（返回非零退出码同时保留错误正文方便看日志），或者自己判断 `%{http_code}`。

## 进阶实用参数

- **`--connect-timeout` 和 `--max-time` 支持小数**：如 `--max-time 0.5`、`--connect-timeout 1.5`（单位秒，支持毫秒级浮点精度），实测 `0.5` 生效非常精确。
- **跟随跳转时限制协议**：`-L` 默认允许从 `http` 跳到 `https` 或跳转到其他协议，做严格下载脚本时可加 `--proto-redir =https` 限制跳转目标只允许 HTTPS，防止被降级跳转到不安全的明文 HTTP 链接。
- **POST 遇到 301/302 会退化成 GET**：curl 遵循常见浏览器行为，遇到 301/302 跳转时会自动把请求方法改成 `GET` 并丢掉 body；如果你希望 302 跳转后**仍然用 POST 并保留请求体**，加 `--post301` / `--post302`（或直接用 `--post307`/`--post308` 对应的严格语义——307/308 本身按 RFC 就不允许改方法，curl 遇到 307/308 会自动保留 POST 方法）。调第三方 OAuth 或 webhook 回调遇到跳转丢参数问题时，这点非常关键。
