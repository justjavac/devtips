---
title: 'curl 只取响应头或分离保存响应头与响应体'
slug: curl-response-headers
summary: 'curl -I 只看响应头，-D 文件 -o 文件把头体和正文分开存，方便程序分别处理。'
category: dev-basics
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows, Schannel)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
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

## 常见报错与排查对照

分离响应头与响应体看似只是 `-D` 和 `-o` 的组合，真正踩坑的地方在于重定向多段头、`-I` 的 HEAD 语义差异，以及直接把 HTTP 头块当配置文本解析：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 -L -D headers.txt 后按 grep 找 Content-Type 出现两行甚至拿到旧页面的类型 | 跟随重定向时 -D 会把链路上每一跳（301/302 → 200）的响应头依次追加写进同一个文件，不是只写最后一跳 | 按空行把文件切成多个状态行+头部块，只取最后一个状态为 2xx 的块；或直接用 -w 的 %header{content-type} |
| 写了 -w "%{header{content-type}}" 输出只有孤零零一个 } 花括号 | curl 提取响应头的正确 -w 语法是 %header{name}（不带外层大括号），%{} 形式会解析失败并残留字符 | 写成 -w "ct=%header{content-type}"，变量名大小写不敏感（%header{Content-Type} 亦可） |
| 脚本用 -I 测通就以为 GET 接口也没问题，结果业务 GET 一调就 405 或 500 | curl -I 发的是 HEAD 请求，后端路由可能没单独实现 HEAD（Flask/Express 通常自动处理，自定义 handler 未必），CDN/WAF 对 HEAD 策略也不同 | 探测真实下载行为用 GET 加 -r 0-0（只取第 1 字节）或 -o NUL 看实际 GET 状态码与响应头 |
| 用 PowerShell 把 curl -I 的每行转成对象时属性名带 \r 导致点语法取不到值 | HTTP 标准响应头每行以 \r\n 结尾，重定向进变量或文件后行尾可能残留不可见 \r | 解析前先 -replace "\r","" 去回车，或者用 split(":") 切两列后对 value 做 Trim() |
| -D -（输出到标准输出）配合重定向到文件后，正文里混进了 HTTP/1.1 200 OK | -D - 把响应头写进标准输出流，如果没加 -o 分开正文，头和体就混在同一个流里 | 保存文件时永远用 -D headers.txt -o body.bin 分开写；屏幕上临时看才用 -i（头+体混显仅供人眼阅读） |

## 进阶实战：重定向头块分离与 %header{} 精确取值验证

生产环境里 302 跳到正式接口几乎是常态。下面脚本起了一个 `/start`（302）→ `/final`（200 JSON）的本地服务，演示 `-L -D` 落盘的文件里其实有**两段完整 HTTP 头**，以及怎么用正确姿势只拿最终那一跳的字段。

```python
import json
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class H(BaseHTTPRequestHandler):
    def do_HEAD(self):
        body_len = len(json.dumps({"ok": True, "payload": "hello"}, ensure_ascii=False).encode("utf-8"))
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(body_len))
        self.send_header("X-Trace", "head-final-no-body")
        self.end_headers()

    def do_GET(self):
        if self.path == "/start":
            self.send_response(302)
            self.send_header("Location", "/final")
            self.send_header("Content-Type", "text/html")
            self.send_header("X-Trace", "hop-302")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        body = json.dumps({"ok": True, "payload": "hello"}, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("X-Trace", "final-200")
        self.send_header("X-Request-Id", "req-abcdef-123456")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass


server = ThreadingHTTPServer(("127.0.0.1", 0), H)
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
base = f"http://127.0.0.1:{server.server_address[1]}"


def parse_header_blocks(text):
    text = text.replace("\r\n", "\n")
    blocks = []
    cur = {}
    status = None
    for line in text.split("\n"):
        if not line.strip():
            if status is not None:
                blocks.append((status, cur))
            status = None
            cur = {}
            continue
        if line.startswith("HTTP/"):
            status = line.strip()
            cur = {}
        elif ":" in line:
            k, v = line.split(":", 1)
            cur[k.strip().lower()] = v.strip()
    if status is not None:
        blocks.append((status, cur))
    return blocks


try:
    with tempfile.TemporaryDirectory() as td:
        td = Path(td)
        hf = td / "headers.txt"
        bf = td / "body.json"

        r = subprocess.run(
            ["curl", "-sS", "--noproxy", "*", "-L", "-D", str(hf), "-o", str(bf), f"{base}/start"],
            capture_output=True, text=True, encoding="utf-8",
        )
        assert r.returncode == 0, r.stderr
        raw_dump = hf.read_text(encoding="utf-8")
        body_text = bf.read_text(encoding="utf-8")
        blocks = parse_header_blocks(raw_dump)
        print(f"redirect_D_blocks={len(blocks)} statuses={[b[0] for b in blocks]}")
        print(f"block0_content_type={blocks[0][1].get('content-type')} final_content_type={blocks[-1][1].get('content-type')}")
        print(f"body_clean_no_headers={'HTTP/' not in body_text} body={body_text}")
        assert len(blocks) == 2 and blocks[0][1]["content-type"] == "text/html"
        assert blocks[-1][1]["content-type"] == "application/json; charset=utf-8"
        assert "HTTP/" not in body_text

        w = subprocess.run(
            [
                "curl", "-sS", "--noproxy", "*", "-L", "-o", "NUL",
                "-w", "status=%{http_code} ct=%header{content-type} reqid=%header{x-request-id} redirects=%{num_redirects}",
                f"{base}/start",
            ],
            capture_output=True, text=True, encoding="utf-8",
        )
        print("write_out_header_syntax:", w.stdout)
        assert w.returncode == 0 and "status=200" in w.stdout and "ct=application/json" in w.stdout and "reqid=req-abcdef-123456" in w.stdout and "redirects=1" in w.stdout

        head = subprocess.run(["curl", "-sS", "--noproxy", "*", "-I", f"{base}/final"], capture_output=True, text=True, encoding="utf-8")
        parts = head.stdout.replace("\r\n", "\n").split("\n\n", 1)
        cl_line = [l for l in parts[0].split("\n") if l.lower().startswith("content-length:")][0]
        declared_len = int(cl_line.split(":")[1].strip())
        actual_body_bytes = len(parts[1].encode("utf-8")) if len(parts) > 1 else 0
        print(f"head_declared_content_length={declared_len} head_actual_body_bytes={actual_body_bytes} has_x_trace={'head-final-no-body' in parts[0]}")
        assert declared_len > 0 and actual_body_bytes == 0 and "head-final-no-body" in parts[0]

    print("ALL_ASSERTIONS_PASSED")
finally:
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)
```

下面是真实跑出来的结果而非手写的示意：在 curl 8.23.0 (Windows) + 本地 302→200 与 HEAD 回环测试服务 临时沙盒中执行该脚本退出码为 0，输出为：

```text
redirect_D_blocks=2 statuses=['HTTP/1.0 302 Found', 'HTTP/1.0 200 OK']
block0_content_type=text/html final_content_type=application/json; charset=utf-8
body_clean_no_headers=True body={"ok": true, "payload": "hello"}
write_out_header_syntax: status=200 ct=application/json; charset=utf-8 reqid=req-abcdef-123456 redirects=1
head_declared_content_length=32 head_actual_body_bytes=0 has_x_trace=True
ALL_ASSERTIONS_PASSED
```

第 1 段 `-D headers.txt` 解析出 `2` 个头块（`HTTP/1.0 302 Found` 和 `HTTP/1.0 200 OK`），第一块的 `Content-Type` 是 `text/html`，最后一跳才是 `application/json; charset=utf-8`——如果你的脚本 grep 第一个 `content-type` 就把下载文件当网页处理，就是这么踩坑的。第 2 段 `-w` 用 `%header{content-type}` 和 `%header{x-request-id}` 不用建任何临时文件就精确拿到了最终响应头的值（`reqid=req-abcdef-123456`），而且只对应**最后一跳响应**（`redirects=1`）。最后 `HEAD` 验证 `head_declared_content_length=32` 而 `head_actual_body_bytes=0`：HEAD 响应头里的 `Content-Length` 告诉客户端「如果发 GET 正文会是多少字节」，但服务器实际发送的正文确实是 0 字节。

## 适用场景延伸与替代选择

按下游用途选最轻量的取头方式：程序要单个值就别先落盘再 grep，排障留证据才需要完整头文件。

- 脚本里只取某一个响应头（如 Content-Type 或 trace ID）：直接用 `-w '%header{content-type}'` 配合 `-o NUL`，不落临时文件也无需处理 `\r` 换行。
- 排查带 302 跳转的完整响应链与 Set-Cookie：用 `-L -D headers.txt -o body.bin` 分开保存，分析时只取最后一个 2xx 头块。
- 想确认服务端是否支持断点续传或内容长度：用 `-I`（HEAD）或更真实的 `GET` 配 `-r 0-0`；后端禁了 HEAD 时用 HEAD 探测结果不可信。
- 写 PowerShell 解析脚本时：优先 `Invoke-WebRequest` 的 `.Headers` 字典属性（注意 PS 5.1/7 类型差异），或读文件后先去掉行尾 `\r` 再切分。
