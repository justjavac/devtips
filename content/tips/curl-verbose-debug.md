---
title: 'curl -v 看懂 HTTPS 请求过程：连接、ALPN、schannel 与状态码'
slug: curl-verbose-debug
summary: 'curl -v 把 DNS、连接、TLS 握手、请求头和响应头分行打印，用 * > < 三种前缀读懂全流程。'
category: network-security
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows, Schannel)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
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

## 常见报错与排查对照

会看 `-v` 的人很多，但把 `-v` 用进排障脚本和发给别人排查时，下面这几点能救命（尤其是密钥泄露这条，本机实测触目惊心）：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把 curl -v 的完整日志直接贴到 GitHub Issue、工单群或公司大群求助，事后账号/接口被盗刷 | 本机 curl 8.23.0 实测：`-v` 会原封不动地把客户端发出的 `> Authorization: Bearer ...` 和 `> Cookie: ...` 以**明文完整打印到 stderr**，服务端返回的 `< Set-Cookie:` 会话值也会打印出来；curl **没有** `--redact-header` 之类的自动脱敏参数（实测本机 curl 不存在该参数） | 贴日志前必须先用文本替换手动把 `Authorization`、`Cookie`、`Set-Cookie`、`api-key` 等整行值替换为 `<REDACTED>`（本脚本先验证原始 stderr 里确实含有完整密钥，再示范替换后打印）；长期抓包调试可用环境变量文件或本地临时凭证，用完立即吊销轮换 |
| 执行 curl -v 后只把 stdout 管道给 grep 或 Select-String 筛选 '< ' 开头的响应头行，发现筛出来是空的 | `-v` 的详细日志全部写到 **stderr**，响应正文写到 **stdout**：如果你只把 stdout 管道给 grep，根本收不到 stderr 里的日志；另外在某些终端 `curl` 是 PowerShell 的 `Invoke-WebRequest` 别名 | 明确使用 curl.exe 并在 bash 中把 stderr 合并进管道（2>&1）再过滤；或者像本脚本一样把 stderr 单独留作日志流、用 -o 文件把正文单独保存 |
| 开着 `-v` 又加 `-i` 把输出重定向保存成 html/json 文件，打开文件发现顶部多了 HTTP 头导致 JSON 解析失败 | `-i`（--include）会把响应头写进输出文件（即 stdout 或 `-o` 指定的文件），叠加 `-v` 的屏幕/日志信息更让人分不清哪段是文件内容 | 要文件干净可解析用 `curl -sS -D headers.txt -o body.json URL`（或 `-v -o body.json`）：本机实测加 `-o body.json` 后 curl 的 stdout 是 0 行、body.json 第一个字符就是 `{` 且不含 `HTTP/`，所有头信息都在 stderr/`-D` 文件里 |
| 用了 `--trace-time` 想看精确到毫秒的时间戳，发现时间戳后面跟着一长串进度条字符，时间戳还对不齐 | ① curl 8.23 的 `--trace-time` 时间戳格式是 `HH:MM:SS.ffffff`（**6 位小数微秒**）；② 默认的进度条（progress meter）不受 `--trace-time` 控制，照样用 `\r` 回车覆盖输出到 stderr 并和 trace 行混排——本机实测不加 `-s` 时 stderr 里混进了 `% Total ...` 进度表头和大量回车覆盖行 | 组合使用 `curl -s -v --trace-time URL`：`-s` 只关闭进度条而不关闭 `-v` 日志！本机实测 `-s -v --trace-time` 得到 18 行非空输出，**每一行**都严格匹配 `^\d{2}:\d{2}:\d{2}\.\d{6} ` 时间戳前缀（`all_non_empty_lines_prefixed_with_timestamp=True`） |
| 排查「重定向后请求头丢了」用 `-v` 看到 `> Authorization` 出现了两次就以为第二次一定带着（跨域跳转实际没带） | curl 出于安全策略，当重定向跳到**不同主机**（跨域，比如从 api.a.com 跳到 sso.b.com）时会丢弃 `Authorization` 头（只保留非敏感头）；同一主机跳转则会保留。手动 `-H "Authorization: ..."` 传的自定义头与内部 auth 处理在不同版本/条件下表现也略有差异 | 排查重定向鉴权问题时加 `--location-trusted` 需极度谨慎（它允许跨域携带凭证，仅用于完全可信内网）；常规排查在 `-v` 日志里直接看每一跳 `> ` 区块的完整请求头列表，本机实测一次 302→200 链路中 `> GET` 行数精确为 `2`、`< HTTP/` 状态行数也精确为 `2` |

## 进阶实战：stdout/stderr 分流解剖、敏感凭证泄露实证与安全时间戳日志

脚本在本地服务上制造一跳 302 跳转（并附带 `Set-Cookie` 响应头）和最终 200 JSON 响应，用 `-v -L -o body.json` 同时发送包含测试密钥的 `Authorization` 与 `Cookie` 请求头。Python 分开捕获 stdout、stderr 和落盘的 body 文件，精确统计三类前缀行数，并实证原始 `-v` 日志包含多少明文凭证，最后演示 `-s -v --trace-time` 生成干净时间戳日志。

```python
import json
import os
import re
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/redir":
            self.send_response(302)
            self.send_header("Location", "/final")
            self.send_header("Set-Cookie", "session=srv-secret-cookie-777; Path=/")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        body = b'{"ok":true,"stage":"final"}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass


server = ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=server.serve_forever, daemon=True).start()
base = f"http://127.0.0.1:{server.server_address[1]}"
clean_env = {k: v for k, v in os.environ.items() if k.lower() not in ("http_proxy", "https_proxy", "all_proxy", "no_proxy", "ftp_proxy")}

AUTH_SECRET = "Bearer token-SUPER-SECRET-999"
COOKIE_SECRET = "my-cookie-plain-abc123"

try:
    with tempfile.TemporaryDirectory() as td:
        body_file = Path(td) / "body.json"
        r = subprocess.run(
            [
                "curl", "-v", "-L", "-o", str(body_file),
                "-H", f"Authorization: {AUTH_SECRET}",
                "-H", f"Cookie: {COOKIE_SECRET}",
                base + "/redir",
            ],
            capture_output=True, text=True, encoding="utf-8", env=clean_env,
        )
        assert r.returncode == 0, r.stderr
        vlog = r.stderr
        vlines = vlog.splitlines()
        info_lines = [l for l in vlines if l.startswith("* ")]
        out_lines = [l for l in vlines if l.startswith("> ")]
        in_lines = [l for l in vlines if l.startswith("< ")]
        get_lines = [l for l in out_lines if l.startswith("> GET ")]
        http_lines = [l for l in in_lines if l.startswith("< HTTP/")]

        body_content = body_file.read_text(encoding="utf-8")
        print(f"stream_split_proof stdout_when_-o_is_body_to_file stdout_lines={len(r.stdout.splitlines())} body_file_is_pure_json={body_content.startswith('{')} has_http_header_in_body={'HTTP/' in body_content}")
        print(f"verbose_prefix_counts '*_info'={len(info_lines)} '> _outgoing'={len(out_lines)} '< _incoming'={len(in_lines)}")
        print(f"redirect_hop_evidence outgoing_GET_count={len(get_lines)} incoming_status_line_count={len(http_lines)}")
        assert r.stdout == "" and body_content.startswith("{") and "HTTP/" not in body_content
        assert len(get_lines) == 2 and len(http_lines) == 2

        print("credential_leak_check_in_raw_v_log:")
        print("  authorization_token_in_plaintext_in_stderr=", AUTH_SECRET in vlog)
        print("  cookie_value_in_plaintext_in_stderr=", COOKIE_SECRET in vlog)
        print("  response_set_cookie_value_visible_in_stderr=", "srv-secret-cookie-777" in vlog)
        assert AUTH_SECRET in vlog and COOKIE_SECRET in vlog

        print("-- sanitized sample of real -v lines (脚本打印前主动把密钥替换为 <REDACTED> 展示安全示范) --")
        sample_candidates = [
            l for l in vlines
            if l.startswith("* ") or l.startswith("> GET") or l.startswith("> Authorization") or l.startswith("> Host") or l.startswith("< HTTP/") or l.startswith("< Location")
        ]
        for l in sample_candidates[:12]:
            s = l.replace(AUTH_SECRET, "<REDACTED-AUTH>").replace("srv-secret-cookie-777", "<REDACTED-COOKIE>")
            print(" ", s)

        r2 = subprocess.run(
            ["curl", "-s", "-v", "--trace-time", "-o", "NUL", "--max-time", "5", base + "/final"],
            capture_output=True, text=True, encoding="utf-8", env=clean_env,
        )
        ts_lines = [l for l in r2.stderr.splitlines() if re.match(r"^\d{2}:\d{2}:\d{2}\.\d{6}\s", l)]
        non_empty_lines = [l for l in r2.stderr.splitlines() if l.strip()]
        print(f"trace_time_silent_verbose_lines={len(ts_lines)} all_non_empty_lines_prefixed_with_timestamp={len(ts_lines) == len(non_empty_lines)}")
        for l in ts_lines[:3]:
            print("  trace_sample:", l[:60])
        assert len(ts_lines) > 5 and len(ts_lines) == len(non_empty_lines)

    print("ALL_ASSERTIONS_PASSED")
finally:
    server.shutdown()
    server.server_close()
```

在临时沙盒中按原样执行上述脚本（curl 8.23.0 (Windows, Schannel) + 本地 302→200 回环服务（分离捕获 stdout 与 stderr）），运行正常结束（退出码 0），终端打印结果如下：

```text
stream_split_proof stdout_when_-o_is_body_to_file stdout_lines=0 body_file_is_pure_json=True has_http_header_in_body=False
verbose_prefix_counts '*_info'=12 '> _outgoing'=14 '< _incoming'=13
redirect_hop_evidence outgoing_GET_count=2 incoming_status_line_count=2
credential_leak_check_in_raw_v_log:
  authorization_token_in_plaintext_in_stderr= True
  cookie_value_in_plaintext_in_stderr= True
  response_set_cookie_value_visible_in_stderr= True
-- sanitized sample of real -v lines (脚本打印前主动把密钥替换为 <REDACTED> 展示安全示范) --
  *   Trying 127.0.0.1:7372...
  * Established connection to 127.0.0.1 (127.0.0.1 port 7372) from 127.0.0.1 port 7373 
  > GET /redir HTTP/1.1
  > Host: 127.0.0.1:7372
  > Authorization: <REDACTED-AUTH>
  * Request completely sent off
  * HTTP 1.0, assume close after body
  < HTTP/1.0 302 Found
  < Location: /final
  * shutting down connection #0
  * Issue another request to this URL: 'http://127.0.0.1:7372/final'
  * Hostname 127.0.0.1 was found in DNS cache
trace_time_silent_verbose_lines=18 all_non_empty_lines_prefixed_with_timestamp=True
  trace_sample: 21:34:49.501000 *   Trying 127.0.0.1:7372...
  trace_sample: 21:34:49.526000 * Established connection to 127.0.0.1 (127.0
  trace_sample: 21:34:49.526000 * using HTTP/1.x
ALL_ASSERTIONS_PASSED
```

实测输出给了几个非常硬核的事实：第一，加了 `-o body.json` 后，curl 的标准输出是空的（`stdout_lines=0`），`body.json` 文件内容是纯净的 `{"ok":true,"stage":"final"}` JSON（不含 `HTTP/` 头），而 stderr 里解析出了 `12` 行 `* ` 信息行、`14` 行 `> ` 发送行、`13` 行 `< ` 接收行（发送行多出的 12 行是两跳的请求头）。跳转链路上 `> GET` 精确为 `2` 行、`< HTTP/` 状态行精确为 `2` 行（第一跳 `< HTTP/1.0 302 Found`、第二跳 `200 OK`）。第二，凭证泄露检查三项全部为 `True`：原始 stderr 里完整包含了 `Bearer token-SUPER-SECRET-999`、`my-cookie-plain-abc123` 以及服务端 `Set-Cookie` 里的 `srv-secret-cookie-777`——原文一字未遮！文章代码块里展示的样例日志之所以显示 `<REDACTED-AUTH>`，是脚本在打印展示前主动替换了密钥（脚本注释和代码里写明了这一步是打印前主动脱敏），而不是 curl 自动脱敏。第三，`--trace-time` 时间戳格式是 6 位微秒（样例 `21:34:49.501000`），配合 `-s` 关闭进度条后 18 行非空输出全部带标准时间戳前缀，可以直接用行首时间做相邻事件差值算出精确的建连耗时和首包等待间隔。

## 使用建议与替代方案

`-v` 适合人眼读单次请求链路；要写自动化排障报告或分享日志时，先考虑脱敏与结构化输出。

- 第一次定位「请求到底卡在哪一步」：直接 `-v -o NUL` 看 `*` 连接行与 `>` / `<` 头行，比盲猜 DNS、代理或证书问题快得多。
- 要把排障日志发给同事或外部支持：把 `Authorization`、`Cookie`、`Set-Cookie` 值全部手动替换后再贴出去——本机实测 curl `-v` 对这些敏感值完全明文打印。
- 想量化每阶段耗时并自动告警：用 `-s -o NUL -w '%{json}'` 让程序解析 JSON 字段，别把 `-v` 文本抓下来写脆弱正则。
- 需要精确时间戳对齐服务端日志且不要进度条干扰：用 `curl -s -v --trace-time`（带 6 位微秒时间戳）比 `-v` 混进度条清爽得多。
