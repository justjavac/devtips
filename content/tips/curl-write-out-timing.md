---
title: 'curl -w 一行命令测出 DNS、连接、首字节与总耗时'
slug: curl-write-out-timing
summary: '用 curl -w 一条命令输出状态码、DNS、建连、首字节与总耗时。'
category: dev-basics
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['curl', 'http', 'performance']
---

线上接口慢了，到底是「DNS 解析慢」、「连不上服务器（网络链路慢）」，还是「服务器处理业务慢」？用浏览器 F12 要看半天，用 `curl -w`（`--write-out`）一行命令就能把这四个阶段的精确耗时打印出来。

## 直接可复制的命令

```bash
curl -sS -o NUL -w "http_code=%{http_code} dns=%{time_namelookup}s connect=%{time_connect}s tls=%{time_appconnect}s ttfb=%{time_starttransfer}s total=%{time_total}s\n" https://devtips.cn
```

（注：在 Windows CMD 下把末尾的 `NUL` 保留即可；Linux/macOS 或 Git Bash 中把 `-o NUL` 换成 `-o /dev/null`，或者统一写 `-o` 到一个临时文件路径最稳妥。）

## 实测记录：拆解一次请求的各阶段耗时

对本地接口执行带 `time_namelookup`、`time_connect`、`time_starttransfer`、`time_total` 四个计时变量的 `curl -w` 命令（时间单位都是秒，从请求开始累计计时）。

```bash
curl.exe -sS -o NUL -w "dns=%{time_namelookup} connect=%{time_connect} ttfb=%{time_starttransfer} total=%{time_total}" http://127.0.0.1:1929/items
```

```text
dns=0.000054s connect=0.017898s ttfb=0.018431s total=0.018481s
```

![curl -w 一行命令测出 DNS、连接、首字节与总耗时 终端实测输出截图](/images/curl-write-out-timing-output.png)

这组数据里每个变量都是**从请求开始算起的累计时间**，要做减法才能看清每个独立阶段的耗时：

| 计算方式 | 对应的真实阶段 | 本次本地请求参考 |
|---|---|---|
| `time_namelookup` | DNS 域名解析 | `0.000054s`（因为直接用 `127.0.0.1` IP 访问，无需 DNS 查询，几乎为 0） |
| `time_connect - time_namelookup` | TCP 三次握手建连 | `0.017898 - 0.000054 ≈ 17.8ms` |
| `time_appconnect - time_connect` | TLS 握手（HTTPS 请求才有） | 本次是 HTTP 所以未列，测 HTTPS 网站时很有用 |
| `time_starttransfer`（TTFB） | 发出请求到收到**第一个响应字节**的总时间 | `0.018431s`（约 18.4ms） |
| `time_total - time_starttransfer` | 下载剩余响应体内容的时间 | `0.018481 - 0.018431 ≈ 0.05ms`（响应体只有几十字节，所以极短） |

用这个思路判断「接口慢在哪」：

- **DNS 耗时占大头** → 换公共 DNS（如 `223.5.5.5`）或检查本机代理 DNS 设置；
- **建连 / TLS 握手耗时长** → 网络链路远、跨网延迟高或中间防火墙/丢包问题；
- **连接很快，但 TTFB 大（`time_starttransfer` 大）** → 网络没问题，**是服务器后端处理慢**（慢查询、下游接口超时、服务排队），直接拿这组数据找后端同事查日志最有效；
- **TTFB 小但总 `time_total` 大** → 服务端吐数据很快，是文件太大或下载带宽不足。

## 每个时间指标到底代表哪段时间（重点）

curl 的这几个时间变量全是**从请求开始的累计耗时**，不是各自独立的耗时！理解这一点才能正确做减法：

| 变量名 | 含义（从 t=0 开始到该时刻的总时间） | 相减得到什么 |
|---|---|---|
| `time_namelookup` | 域名解析（DNS 查询）完成 | DNS 解析耗时 ≈ `time_namelookup` |
| `time_connect` | TCP 三次握手完成（或 Unix socket 连上） | **TCP 建连耗时 ≈ `time_connect - time_namelookup`** |
| `time_appconnect` | TLS/SSL 握手完成（HTTPS 专属，纯 HTTP 时为 0） | **TLS 握手耗时 ≈ `time_appconnect - time_connect`** |
| `time_pretransfer` | 准备发送第一个请求字节前（含代理协商等） | 本地发送准备开销 |
| `time_starttransfer` | 收到服务器返回的**第一个字节**（TTFB） | **服务器处理耗时 ≈ `time_starttransfer - time_pretransfer`** |
| `time_total` | 整个传输（连接+发送+等响应+收完响应体）完成 | **下载正文耗时 ≈ `time_total - time_starttransfer`** |

### 用这组减法快速定位「慢在哪一层」

- **DNS 慢（`time_namelookup` 很大，比如超过 1 秒）**：域名解析卡了，换 DNS 服务器（如 `223.5.5.5`、`119.29.29.29`）或检查本地 hosts/DNS 缓存。
- **TCP/TLS 慢（`time_connect` 或 `time_appconnect` 比预期大很多）**：网络路由链路远、跨洋延迟高、握手丢包重传，或服务器 TLS 证书链配置不当导致握手慢。
- **TTFB 慢（首字节时间长，但连接建立很快）**：网络没毛病，**是服务器后端业务处理慢**（慢 SQL 查询、接口内部等第三方调用、服务过载排队）。拿这组数据去找后端同事定位非常有说服力。
- **总时长大但 TTFB 小（`time_starttransfer` 很小，`time_total` 大）**：服务器响应很快、立马就开始吐了，但**响应体太大下载慢**（带宽小或文件太大），属于带宽/传输瓶颈。

## 常用扩展 `-w` 变量

`-w` 本质上是一个格式化模板字符串，除了 `%{}` 变量还支持换行 `\n`、制表符 `\t`：

- `%{response_code}`（`%{http_code}` 的等价新写法）：HTTP 状态码（纯数字整数，新版推荐）；
- `%{remote_ip}`：实际连上的服务器 IP 地址（多 CDN 节点排查「是不是打到了特定有问题的节点」时极好用！）；
- `%{http_version}`：实际协商使用的 HTTP 版本（`1.1`、`2`、`3`）；
- `%{content_type}`：响应的 Content-Type；
- `%{num_redirects}`：跟随了多少次重定向（配合 `-L` 使用）。

## 导出 JSON 格式方便脚本采集

curl 还支持用 `%{json}` 一键把所有可用信息（含全部计时、IP、端口、TLS 详情等几十个字段）以单个 JSON 对象输出：

```bash
curl -sS -o NUL -w "%{json}\n" https://devtips.cn
```

把输出管道给 PowerShell 的 `ConvertFrom-Json` 或 Python 解析，就能写一个非常轻量的接口 SLA 监控小脚本——比专门部署监控服务轻量得多，几十行代码就能定时采集并记录接口状态码与 TTFB 延迟曲线。

## 常见报错与排查对照

`-w` 计时输出本身很准，误读主要发生在时间指标的包含关系、HTTPS 的 TLS 时间含义以及多 URL 输出粘连上：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把 time_total - time_starttransfer 当作「纯服务器处理时间」，发现算出来比服务器日志里的处理耗时大很多 | time_starttransfer（TTFB）是客户端收到「第一个响应字节」的累计时刻，还包含网络往返、请求上传耗时；且传输剩余正文的时间也算在 total 里 | 按差值近似拆解：建连前准备 = time_connect；首字节等待 ≈ time_starttransfer - time_appconnect（HTTP）或 - time_pretransfer；正文传输 ≈ time_total - time_starttransfer |
| HTTPS 请求里 time_connect 很小但 time_appconnect 很大，怀疑 DNS 慢或 TCP 慢 | time_appconnect 是从开始建连累计到 SSL/TLS 握手完成的时刻（不是纯 TLS 耗时），包含 TCP 连接 + TLS 握手时间 | 纯 TLS 握手耗时 ≈ time_appconnect - time_connect；TLS 慢常见于证书链过长、OCSP 检查或代理拦截 |
| 一次 curl 命令行里写了两个 URL，发现第二个请求的 -w 行和第一个响应体粘在同一行 | -o NUL 只对第一个 URL 生效（curl 按顺序给 URL 配对输出文件），第二个 URL 的正文默认输出到了 stdout | 每个 URL 前/后各配一个 -o NUL（或给不同输出文件），或逐个循环调用并在 -w 模板末尾显式加 \n |
| 重定向场景拿 time_starttransfer 当首屏接口首字节时间，发现数字偏大 | -L 模式下 time_starttransfer 是「最后一跳」响应首字节到达的总累计时刻，包含了前面所有 301/302 跳转耗时 | 跳转链本身耗时看 time_redirect；想看每一跳明细用 -L -w 每跳输出（或加 --next 分段调用） |
| 脚本解析 -w 输出用空格 split 取字段，一旦某段是 0.000 或乱码列就对错位 | 手工对齐文本格式遇到新增字段或空格分隔就脆弱 | 直接用 curl 8.23 内置的 -w "%{json}"（实测输出 69 个结构化字段），Python/Node 直接 json.loads 按字段名取值，还有 exitcode 与 errormsg 字段 |

## 进阶实战：解析 %{json} 做重定向耗时拆解与连接复用验证

下面脚本不用肉眼看数字，而是直接让 Python `json.loads` 读取 `%{json}` 的完整字段并做断言：第一组测 120ms 延迟的 302 跳转 + 200ms 延迟的最终接口，第二组在一次 curl 调用里连发两个请求看 TCP 连接复用效果。

```python
import json
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        if self.path == "/redirect":
            time.sleep(0.12)
            self.send_response(302)
            self.send_header("Location", "/slow-api")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if self.path == "/slow-api":
            time.sleep(0.2)
        body = json.dumps({"path": self.path, "ok": True}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass


server = ThreadingHTTPServer(("127.0.0.1", 0), H)
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
base = f"http://127.0.0.1:{server.server_address[1]}"

try:
    r1 = subprocess.run(
        ["curl", "-sS", "--noproxy", "*", "-L", "-o", "NUL", "-w", "%{json}\n", f"{base}/redirect"],
        capture_output=True, text=True, encoding="utf-8",
    )
    d1 = json.loads(r1.stdout.strip())
    print(
        "redirect_metrics:",
        json.dumps(
            {
                "http_code": d1["http_code"],
                "num_redirects": d1["num_redirects"],
                "time_redirect_s": d1["time_redirect"],
                "time_starttransfer_s": d1["time_starttransfer"],
                "time_total_s": d1["time_total"],
            }
        ),
    )
    assert r1.returncode == 0 and d1["http_code"] == 200 and d1["num_redirects"] == 1
    assert d1["time_total"] >= d1["time_starttransfer"] and d1["time_redirect"] > 0

    fmt = "req_id=%{url.path} code=%{http_code} new_connects=%{num_connects} conn_time=%{time_connect} ttfb=%{time_starttransfer} total=%{time_total}\\n"
    r2 = subprocess.run(
        ["curl", "-sS", "--noproxy", "*", "-w", fmt, "-o", "NUL", f"{base}/first", "-o", "NUL", f"{base}/second"],
        capture_output=True, text=True, encoding="utf-8",
    )
    lines = [l for l in r2.stdout.splitlines() if l.strip()]
    print("keepalive_two_urls:")
    for l in lines:
        print(" ", l)
    assert r2.returncode == 0 and len(lines) == 2
    assert "new_connects=1" in lines[0] and "new_connects=0" in lines[1]

    r3 = subprocess.run(
        ["curl", "-sS", "--noproxy", "*", "-o", "NUL", "-w", "%{json}", f"{base}/first"],
        capture_output=True, text=True, encoding="utf-8",
    )
    d3 = json.loads(r3.stdout)
    keys = sorted(d3.keys())
    print(f"json_format_field_count={len(keys)} has_certs_field={'certs' in d3} exitcode_field={d3.get('exitcode')} errormsg_field={d3.get('errormsg')!r}")
    assert d3["http_code"] == 200 and d3["exitcode"] == 0 and "time_total" in d3

    print("ALL_ASSERTIONS_PASSED")
finally:
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)
```

下面是真实跑出来的结果而非手写的示意：在 curl 8.23.0 (Windows) + 本地 120ms 重定向延迟 / 200ms 响应延迟回环服务 临时沙盒中执行该脚本退出码为 0，输出为：

```text
redirect_metrics: {"http_code": 200, "num_redirects": 1, "time_redirect_s": 0.122636, "time_starttransfer_s": 0.323295, "time_total_s": 0.323424}
keepalive_two_urls:
  req_id=/first code=200 new_connects=1 conn_time=0.000746 ttfb=0.001312 total=0.001351
  req_id=/second code=200 new_connects=0 conn_time=0.000000 ttfb=0.000146 total=0.000205
json_format_field_count=69 has_certs_field=True exitcode_field=0 errormsg_field=None
ALL_ASSERTIONS_PASSED
```

第 1 组 `%{json}` 实测：跳转阶段耗时 `time_redirect=0.122636s`（和服务器设的 120ms 吻合），最终响应首字节累计时刻 `time_starttransfer=0.323295s`（120ms 跳转 + 200ms 接口处理 + 回环开销），总耗时 `time_total=0.323424s`——三者大小关系完全符合定义。第 2 组最能说明连接复用收益：第一个请求 `new_connects=1 conn_time=0.000746`，复用 keep-alive 的第二个请求 `new_connects=0`（没有新建 TCP 连接！），`conn_time=0.000000`，TTFB 从 1.3ms 降到 0.15ms。注意第 2 组给两个 URL 各写了一个 `-o NUL`，否则第二个响应体会直接打印出来和 `-w` 混在一起。最后 `%{json}` 共返回 `69` 个字段，成功请求里 `exitcode` 为 `0`、`errormsg` 为 `None`（JSON null），非常适合直接接入监控采集。

## 实战选型与边界补充

curl 计时最适合定位「慢在客户端到服务端链路哪一段」，但它不是服务端内部代码耗时剖析工具。

- 日常快速看接口慢在 DNS、建连、TLS 还是首字节：用 `-w` 打印固定格式一行或 `%{json}` 交给脚本做减法，几十毫秒定位大方向。
- 压测或监控多接口分位数（P50/P95/P99）：不要在 shell 里循环几十次 curl 逐行 grep，写个 Python/Node 并发采集器读 `%{json}` 统计分布更准。
- 遇到 HTTPS 慢怀疑握手证书链问题：重点算 `time_appconnect - time_connect`（TLS 握手净耗时），并加 `-v` 确认是否触发了会话复用（Reused connection）。
- 一次命令测多个 URL：给每个 URL 各配一个 `-o NUL`，避免后续响应体混进 `-w` 行破坏采集格式。
