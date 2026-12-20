---
title: 'curl 只取响应头或分离保存响应头与响应体'
slug: curl-response-headers
summary: 'curl -I 只看响应头，-D 文件 -o 文件把头体和正文分开存，方便程序分别处理。'
category: dev-basics
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows, Schannel)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['curl', 'http']
---

调试后端接口或检查下载链接时，经常遇到这些情况：只想看响应头里的 `Content-Type`、`Cache-Control`、`Location` 跳转地址，不想看几 MB 的 HTML 正文；或者想把响应头和 JSON 正文分开保存给脚本处理。`curl` 几个简单参数就能精确控制。

## 三种常用模式

```bash
# 1. 只看响应头（发 HEAD 请求，服务器不会返回正文）
curl -I https://devtips.cn

# 2. 响应头打印在终端、正文输出到文件（终端看头、文件看体）
curl -i -o body.html https://devtips.cn
# 注意 -i 会把头也写进 -o 指定的文件里！如果只是想在屏幕上分开看，不加 -o 即可：
curl -i https://devtips.cn | head -n 20

# 3. 推荐：响应头写进 headers.txt，正文写进 body.json，彻底分离互不污染
curl -sS -D headers.txt -o body.json https://devtips.cn
```

重点说下第 3 种里的 `-D`（`--dump-header`）和 `-o`（`--output`）组合，它比 `-i` 干净得多：**`-i`（`--include`）是把响应头混进正文输出流里**，如果你 `-o result.json` 存的是接口 JSON，文件第一行会是 `HTTP/1.1 200 OK`，导致后续用 `ConvertFrom-Json` 或 `JSON.parse` 解析直接失败！而 `-D headers.txt -o body.json` 各存各的，正文文件里只有纯净的正文。

## 实测记录：`-i` 同屏查看响应头与正文内容

用 `curl.exe -i` 请求本地测试接口，同一屏展示返回的 HTTP 状态行、响应头字段和 JSON 响应体。注意服务端返回的自定义头 `X-Request-Id` 和请求无请求体时服务端的回显格式。

```bash
curl.exe -i http://127.0.0.1:1929/items
```

```text
HTTP/1.1 200 OK
Content-Type: application/json
X-Request-Id: req-8821
Date: Sun, 20 Dec 2026 12:30:28 GMT
Connection: keep-alive
Keep-Alive: timeout=5
Transfer-Encoding: chunked

{"method":"GET","body":null}
```

![curl 只取响应头或分离保存响应头与响应体 终端实测输出截图](/images/curl-response-headers-output.png)

从输出里能直接看到 HTTP 报文的结构：状态行和响应头（`HTTP/1.1 200 OK`、`Content-Type`、`X-Request-Id`、`Transfer-Encoding: chunked` 等）之后有一个**空行**，空行之后才是正文。

`-i` 和 `-D` 两个参数千万别用混：

| 需求 | 正确参数 | 原因 |
|---|---|---|
| 终端里肉眼排查头与体 | `-i` | 简单直观，头与体一起打印 |
| 保存 JSON 给脚本解析（如 `ConvertFrom-Json`） | `-D headers.txt -o body.json` | 头写进单独文件；若用 `-i` 存 JSON 文件，第一行 `HTTP/1.1 200 OK` 会让 JSON 解析直接报错 |
| 只要响应头不要正文 | `-I`（HEAD 请求） | 服务器不发送正文；但有些后端对 HEAD 响应与 GET 不完全一致，排查时也可用 `-D - -o NUL` 发 GET 只看头 |

头里的 `X-Request-Id` 这类请求追踪 ID 在定位线上偶发报错时特别有用：抓包或 curl 调试失败后把这个 ID 发给后端同事，就能精确检索到这一次请求的完整日志，而不用按模糊时间范围大海捞针。

## 查看请求头与重定向链

排查「请求为什么没按预期走」，有时光看样子不够，还要看 curl **实际发出去的请求头**（比如有没有自动加 `Content-Type`、Host 头是什么）。用 `-v`（verbose）参数：

```bash
curl -v https://devtips.cn/ -o NUL
```

在输出里（注意 `-v` 信息是输出到 **stderr 标准错误流**，不是 stdout，所以管道 `| grep` 抓不到，要加 `2>&1` 合并错误流）：

- 以 `>` 开头的行是 **curl 发给服务器的请求行与请求头**（如 `> GET / HTTP/1.1`、`> Host: devtips.cn`）；
- 以 `<` 开头的行是 **服务器返回的响应行与响应头**（如 `< HTTP/1.1 200 OK`）；
- 以 `*` 开头的行是 curl 自身的连接、TLS 握手、代理信息。

### 只想看某个特定响应头的值

当你只想拿 `Content-Type` 或自定义业务头（如 `x-request-id`）而不想要所有头，用 `-w` 配合 `--dump-header` 的正则提取思路，或者直接让 curl 把头输出后用 PowerShell 过滤：

```powershell
# 提取响应中的 content-type 头（注意去 \r）
curl -sSI https://devtips.cn | Select-String -Pattern '^content-type:' -CaseSensitive:$false
```

### Windows 下注意文件编码与 `\r`

在 PowerShell 里用 `Get-Content headers.txt` 读 curl 写出的文件，每行末尾可能带不可见的 `\r`（回车符）。把提取出的 header 值拿去拼下一个命令或字符串比较时，最好先 `.Trim()` 去掉首尾空白和 `\r\n`，避免字符串末尾带着一个肉眼看不见的 `\r` 导致判断不相等。

另外 Windows 下 `curl -o NUL` 中的 `NUL` 是 Windows 空设备名（相当于 Linux 的 `/dev/null`），适合直接丢弃正文不创建文件；写成 `/dev/null` 传给 Windows 原生 `curl.exe` 在非兼容 shell 下可能会报错找不到路径。
