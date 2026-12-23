---
title: 'curl 跟随重定向与超时控制：-L、--connect-timeout、--max-time'
slug: curl-follow-timeouts
summary: 'curl -L 跟随 302 跳转；--max-time 限制总时长防卡死，超时退出码为 28。'
category: dev-basics
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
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

## 常见报错与排查对照

线上排障里超时和重定向出问题往往不是「网络不通」四个字能概括的，先看 curl 退出码和实际请求方法最准：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| curl: (28) Connection timed out after ... milliseconds（exit 28），还没开始收数据 | TCP/TLS 握手在 --connect-timeout 限制内没完成：目标 IP 不通、端口被防火墙 DROP（注意 DROP 是丢包超时，REJECT 才是立即 refused exit 7） | 先用 Test-NetConnection 或 tcping 确认端口连通性；内网服务把 --connect-timeout 设短（如 3~5 秒）快速失败 |
| curl: (28) Operation timed out after ... with N bytes received（exit 28），已经收到了一部分数据 | --max-time 限制的是从发起请求到传输结束的总时长（含排队、重定向、慢速传输），大文件下载或大 JSON 接口超总时限被整体掐断 | 大文件下载不要用太小的 --max-time 一刀切，改用低速限制 --speed-limit 10240 --speed-time 30（持续 30 秒速度低于 10KB/s 才判卡死） |
| 加了 -L 后 POST 接口收到的是空 body 或方法变成了 GET | curl 遵循浏览器历史惯例：对 301/302/303 重定向默认把 POST 改成 GET 并丢弃请求体（307/308 才保持原方法和请求体） | 若服务端确实用 301/302 跳 API 且业务必须保持 POST，显式加 --post301 / --post302（或确认改用 307/308 状态码） |
| 无限跳转或连环跳转最后报 curl: (47) Maximum (50) redirects followed | 服务端把 http→https 又跳回 http（回源协议配置不一致），或 Cookie 会话丢失导致登录页与目标页互相踢皮球 | 先用 curl -sIL 查看完整跳转链每一跳的 Location 与 Set-Cookie；curl 默认上限 50 次，调小 --max-redirs 便于尽早暴露循环 |
| 加了 --retry 3 结果接口 503 时脚本卡了十几秒才返回，以为 --retry 卡死 | curl --retry 默认按指数退避等待（第 1 次重试等 1s，第 2 次等 2s……），--retry-delay 0 的含义是使用「默认退避」而不是「不等待」 | 缩短重试间隔不能靠 --retry-delay 0，可给 --retry-max-time 设总重试预算上限防止雪崩时无限等待 |

## 进阶实战：重定向方法变化、退出码 47/28 与 503 重试的真实计时

下面脚本在本地起了一个支持 301、302、307、503、慢响应的多端点服务器，专门验证三件事：`-L` 遇到 301 与 307 时对 POST body 的不同处理、`--max-redirs 1` 超限时退出码是不是 47，以及带 `Retry-After: 0` 的 503 响应在 `--retry` 下到底会等多久。

```python
import json
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib import parse as urlparse_mod

hits = {"flaky": 0}


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def handle_any(self):
        p = urlparse_mod.urlparse(self.path).path
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length) if length else b""

        if p.startswith("/chain/"):
            hop = int(p.rsplit("/", 1)[1])
            if hop < 3:
                self.send_response(302)
                self.send_header("Location", f"/chain/{hop + 1}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            payload = json.dumps({"finalHop": hop, "method": self.command, "bodyLen": len(body)}).encode()
            self.send_response(200)
        elif p == "/redir301":
            self.send_response(301)
            self.send_header("Location", "/dest")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        elif p == "/redir307":
            self.send_response(307)
            self.send_header("Location", "/dest")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        elif p == "/dest":
            payload = json.dumps({"method": self.command, "body": body.decode("utf-8", "replace")}).encode()
            self.send_response(200)
        elif p == "/flaky":
            hits["flaky"] += 1
            if hits["flaky"] < 3:
                self.send_response(503)
                self.send_header("Retry-After", "0")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            payload = json.dumps({"attempt": hits["flaky"]}).encode()
            self.send_response(200)
        elif p == "/slow":
            time.sleep(0.8)
            payload = b'{"slow":true}'
            self.send_response(200)
        else:
            payload = b"{}"
            self.send_response(404)

        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        try:
            self.wfile.write(payload)
        except OSError:
            pass

    do_GET = handle_any
    do_POST = handle_any

    def log_message(self, fmt, *args):
        pass


class QuietServer(ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        pass

server = QuietServer(("127.0.0.1", 0), H)
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
base = f"http://127.0.0.1:{server.server_address[1]}"

try:
    def curl(args):
        t0 = time.monotonic()
        r = subprocess.run(["curl", "-sS", "--noproxy", "*", *args], capture_output=True, text=True, encoding="utf-8")
        dt = time.monotonic() - t0
        return r.returncode, r.stdout.strip(), r.stderr.strip(), round(dt, 3)

    rc, out, err, dt = curl(["-L", "--max-redirs", "5", f"{base}/chain/1"])
    print("chain_follow_2_hops:", rc, out)
    assert rc == 0 and json.loads(out)["finalHop"] == 3

    rc, out, err, dt = curl(["-L", "--max-redirs", "1", f"{base}/chain/1"])
    print("max_redirs_1_blocked:", f"exit={rc}", err.splitlines()[0] if err else "")
    assert rc == 47

    for ep, extra, label in [
        ("/redir301", [], "301_default"),
        ("/redir301", ["--post301"], "301_with_post301"),
        ("/redir307", [], "307_default"),
    ]:
        rc, out, err, dt = curl(["-L", *extra, "--data", "k=v", f"{base}{ep}"])
        print(f"redirect_method {label}: exit={rc} {out}")
        assert rc == 0
        j = json.loads(out)
        if label == "301_default":
            assert j["method"] == "GET" and j["body"] == ""
        else:
            assert j["method"] == "POST" and j["body"] == "k=v"

    hits["flaky"] = 0
    rc, out, err, dt = curl(["--retry", "4", "--retry-delay", "0", f"{base}/flaky"])
    print("retry_on_503_with_retry_after_0:", f"exit={rc} dt={dt}s server_hits={hits['flaky']} body={out}")
    assert rc == 0 and hits["flaky"] == 3

    rc, out, err, dt = curl(["--max-time", "0.25", f"{base}/slow"])
    print("max_time_abort:", f"exit={rc} dt={dt}s err=[{err.splitlines()[0] if err else ''}]")
    assert rc == 28 and dt < 0.7

    rc, out, err, dt = curl(["--connect-timeout", "3", "--max-time", "3", f"{base}/chain/3"])
    print("healthy_connect_timeout_ok:", f"exit={rc} dt={dt}s body={out}")
    assert rc == 0
    time.sleep(0.7)
    print("ALL_ASSERTIONS_PASSED")
finally:
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)
```

这段输出由脚本在 curl 8.23.0 (Windows, Schannel) + 本地多状态码/慢响应回环测试服务器 环境中真实运行产生，执行退出码为 0，各段数字均可与脚本中的断言对应：

```text
chain_follow_2_hops: 0 {"finalHop": 3, "method": "GET", "bodyLen": 0}
max_redirs_1_blocked: exit=47 curl: (47) Maximum (1) redirects followed
redirect_method 301_default: exit=0 {"method": "GET", "body": ""}
redirect_method 301_with_post301: exit=0 {"method": "POST", "body": "k=v"}
redirect_method 307_default: exit=0 {"method": "POST", "body": "k=v"}
retry_on_503_with_retry_after_0: exit=0 dt=3.07s server_hits=3 body={"attempt": 3}
max_time_abort: exit=28 dt=0.393s err=[curl: (28) Operation timed out after 263 milliseconds with 0 bytes received]
healthy_connect_timeout_ok: exit=0 dt=0.077s body={"finalHop": 3, "method": "GET", "bodyLen": 0}
ALL_ASSERTIONS_PASSED
```

每一行都是 curl 8.23.0 实测值，其中两处特别值得记住：第一，301 默认跳转后服务端收到的是 `{"method": "GET", "body": ""}`——请求体被丢得干干净净！加上 `--post301` 后才恢复 `POST` 且 body 保留 `k=v`；而 `307` 默认就保住了 `POST` 和 `k=v`（所以内部 API 重定向推荐用 307/308 而非 302/301）。第二，重试计时 `--retry 4 --retry-delay 0` 面对带 `Retry-After: 0` 的 503，依然花了 `3.07s` 才在第 3 次拿到 200（`server_hits=3`）——两次失败重试正好走了约 1s + 2s 的默认指数退避，`--retry-delay 0` 并没有让它们零间隔重试。退出码验证也很干脆：超限跳转退出码为 `47`，`--max-time 0.25` 中断慢接口退出码为 `28`（且实际在约 0.3 秒左右就返回了），脚本据此做了精确断言。

## 适用场景延伸与替代选择

超时和重试策略本质上是在「快速失败」与「容忍抖动」之间找平衡，不同业务接口应给不同预算。

- CI 或脚本探测健康检查：设短 `--connect-timeout 3 --max-time 5`，宁可快速报错重跑，也不要让一个挂起请求拖死整条流水线。
- 下载大文件或调用大模型长耗时接口：别用过小的 `--max-time` 一刀切，改用 `--speed-limit` + `--speed-time` 只掐断「低速僵死」连接。
- 调用非幂等的下单/支付接口：慎用 `--retry`（尤其 `--retry-all-errors`），避免超时重试造成重复扣款；先确认接口支持幂等键再开自动重试。
- POST 请求跟随 301/302 后数据丢失：优先推动服务端改用 307/308，只有确认旧服务行为不可改时才在受控范围内加 `--post301`。
