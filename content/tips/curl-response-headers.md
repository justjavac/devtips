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

## 本机实测输出

本机用一个返回 JSON 的本地测试服务（端口 `13091`，自定义返回头 `X-Custom-Header: DevTipsLab`）执行：

```bash
curl -sS -D headers.txt -o body.json "http://127.0.0.1:13091/hello"
cat headers.txt
cat body.json
```

真实得到的 `headers.txt` 内容（HTTP 响应头每行以 `\r\n` 结束）：

```text
HTTP/1.1 200 OK
Content-Type: application/json
X-Custom-Header: DevTipsLab
Date: Sun, 20 Dec 2026 12:07:43 GMT
Connection: keep-alive
Keep-Alive: timeout=5
Transfer-Encoding: chunked
```

而 `body.json` 文件里只有干干净净的一行 JSON（没有任何 HTTP 头污染）：

```text
{"ok":true,"path":"/hello","message":"hello from local node server"}
```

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
