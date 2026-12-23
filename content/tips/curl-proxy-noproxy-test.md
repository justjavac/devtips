---
title: 'curl -x 与 --noproxy：指定代理访问同时给内网域名开绕过白名单'
slug: curl-proxy-noproxy-test
summary: 'curl -x 指定代理后用 --noproxy 给指定域名开直连白名单，双服务实测。'
category: network-security
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
updatedAt: 2026-12-23
tags: ['curl', 'network', 'troubleshooting']
---
在公司内网或本地调试环境里，经常遇到一种矛盾的网络配置要求：「访问外网接口必须走公司 HTTP 代理（否则出不去），但是访问公司内网域名或本机服务时又**绝不能走代理**（否则会被代理转发到外网绕远路或 502 报错）」。

curl 的两个参数 `-x` 和 `--noproxy` 组合在一起正好完美解决这个矛盾：`-x` 指定默认代理，`--noproxy` 给特定域名开直连白名单，**匹配 `--noproxy` 的请求优先绕过代理直接连接**。

## 用两个本地服务实测「走代理」与「绕过代理」的差别

为了把请求流向看得一清二楚，我们在本机 `127.0.0.1` 上启动了两个独立的本地 HTTP 服务：

- **模拟代理服务 P**（端口 `11450`）：不真的去外网拉数据，而是收到任何请求后在自己的日志里记一行 `Proxy received: ...`，并直接返回 `PROXY response...`；
- **模拟目标业务服务 T**（端口 `11449`）：在自己的日志里记一行 `Target received: ...`，并返回 `DIRECT response from target server`。

接着用一个不存在的虚构域名 `demo.test` 作为请求目标发两次请求：

1. 只带 `-x` 代理参数访问 `http://demo.test:11449/api`；
2. 同样带 `-x` 参数，但加上 `--noproxy "demo.test"`（示例中用 `--resolve` 把这个虚拟域名临时解析到本机 `127.0.0.1` 以便测试直连，真实内网域名直接可解析时不需要加 `--resolve`）。

观察返回内容和两边服务各自记录的日志：

```bash
curl -x http://127.0.0.1:11450 http://demo.test:11449/api
```

```text
PROXY response (request forwarded/handled by proxy)
# 代理日志: Proxy received: GET http://demo.test:11449/api
```

```bash
curl -x http://127.0.0.1:11450 --noproxy "demo.test" --resolve demo.test:11449:127.0.0.1 http://demo.test:11449/api
```

```text
DIRECT response from target server
# 目标服务日志: Target received: GET /api Host=demo.test:11449
```

![curl -x 与 --noproxy：指定代理访问同时给内网域名开绕过白名单 终端实测输出截图](/images/curl-proxy-noproxy-test-output.png)

## 结果分析：谁收到了请求一目了然

对比两次输出与两端日志，证据链非常清楚：

| 测试 | 客户端收到的响应体 | 代理日志是否新增记录 | 目标服务日志 | 结论 |
|---|---|---|---|---|
| 只加 `-x` | `PROXY response...` | 新增 `GET http://demo.test:11449/api` | 未收到 | 请求发给了代理，**由代理服务器决定怎么处理**（对客户端来说连目标 IP 都不用解析） |
| 加 `-x` 同时加 `--noproxy "demo.test"` | `DIRECT response from target server` | **没有新增请求** | 新增 `GET /api Host=demo.test:11449` | `--noproxy` 覆盖/排除了代理设置，curl 直连了目标服务并带上了正确的 `Host` 头 |

注意第一组代理收到的请求行格式：`GET http://demo.test:11449/api` 是一个**完整的绝对 URL**（而不是普通的 `/api` 相对路径）——这正是标准 HTTP 正向代理协议的特征：客户端把完整目标 URL 告诉代理，让代理代替自己去取资源。

## 参数优先级与域名匹配规则

搞清优先级写配置就不会打架：

- **`--noproxy` 优先级最高**：只要 URL 的主机名匹配 `--noproxy` 里给出的规则，无论是 `-x` 命令行参数、还是 `http_proxy` / `HTTP_PROXY` / `ALL_PROXY` 环境变量里配置的代理都会被忽略。
- **白名单列表写法**：用英文逗号分隔多个域名或 IP，支持以点开头的域名后缀通配（例如 `.internal` 或 `*.internal` 匹配所有以 `.internal` 结尾的内网域名）：

  ```bash
  # 外网请求走公司代理 proxy.corp:8080，但 localhost、本机回环和所有 .internal 内网域名直连
  curl -x http://proxy.corp:8080 --noproxy "localhost,127.0.0.1,.internal" https://api.example.com/data
  ```

- **环境变量方式适合写进终端会话全局生效**（在 PowerShell 中这样设置）：

  ```powershell
  $env:HTTP_PROXY = "http://proxy.corp:8080"
  $env:HTTPS_PROXY = "http://proxy.corp:8080"
  $env:NO_PROXY   = "localhost,127.0.0.1,.internal"   # 与环境变量配合的绕过列表
  ```

  设置后当前 PowerShell 窗口里运行的 `curl.exe` 会自动读取这些环境变量；关掉窗口即失效，不污染全局系统设置。如果系统里已经设了 `NO_PROXY`，注意它跟命令行 `--noproxy` 同时给时 **curl 以命令行 `--noproxy` 为准**。

## 常见误区：为什么对本机 `127.0.0.1` 测试有时「不走代理」

细心的你可能发现：有时候你用 `curl -x http://proxy:8080 http://127.0.0.1:8080` 测代理，发现根本没走代理！这往往是因为你的环境里**已经配置了默认 `NO_PROXY`（很多开发环境默认就含 `localhost,127.0.0.1`）** 绕过了本机回环地址。做代理测试时用一个非回环域名的测试地址（像上面示例用 `demo.test`）就能避开本机直连规则的干扰，测出代理的真实行为。

## 常见报错与排查对照

用自建代理服务器实测「请求到底发给了谁」比看文档直观得多——下面是本机代理矩阵验证出的精确匹配规则与常见误解：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为 `--noproxy exact.test` 只匹配 `exact.test` 本身，`sub.exact.test` 还会走代理（结果实测子域名也直连了！） | libcurl 的 NO_PROXY 域名匹配规则是「域名本身 + 其所有子域名」：本机实测 `noproxy` 填 `exact.test` 时，`exact.test` 和 `sub.exact.test` 都直连（via=target），而 `notexact.test` 不匹配（via=proxy）——前缀多出的字符必须落在标签边界上，所以 `notexact.test` 不会误匹配 `exact.test` | 利用这个规则写内网白名单很方便：写 `--noproxy "corp.internal"` 就能同时放行主域和全部 `*.corp.internal` 子域，且不会误伤名字里碰巧带 corp.internal 字样的外部域名（如 notcorp.internal） |
| 纠结 `--noproxy` 里域名前加不加英文句点 `.`（写 `.internal.test` 还是 `internal.test`） | 本机 curl 8.23 实测：带前导点的 `.suffix.test` 和不带点等价——裸域 `suffix.test`、一级子域 `a.suffix.test`、甚至多级子域 `deep.a.suffix.test` **全部命中直连**，而 `notsuffix.test` 走代理。也就是说在现代 libcurl 里前导点写不写都能匹配裸域和所有子域 | 团队统一写不带点的裸域名（如 `noproxy = ".internal, localhost, 127.0.0.1"` 或 `internal` 均可），最重要的是不要用 `notexact.test` 这种粘连后缀去猜测不会匹配；边界按点号标签对齐 |
| 设置了 `--noproxy ""` 期望「清空默认绕过列表」，结果连指定 `-x` 的请求也没走代理或行为困惑 | 本机实测 `-x proxy --noproxy ""` 时请求依然走了代理（`noproxy_empty_string_still_forces_proxy_for_all=True`）——`--noproxy` 传空字符串的含义是「NO_PROXY 白名单列表为空（没有任何域名豁免代理）」，所以所有请求都交给代理！ | 分清两种「全量」语义：`--noproxy ""`（空字符串）= 不豁免任何主机、全部走代理（测试强制走代理时用它覆盖环境变量里的 NO_PROXY 很有用）；`--noproxy "*"`（星号）= 豁免所有主机、完全不走代理（临时强制直连绕开代理环境变量时用它） |
| HTTP 请求配了 `-x` 代理时用了 `--resolve 域名:端口:IP`，但目标服务器收不到或代理返回无法解析域名 | 普通 HTTP 走代理（不加 `-p`）时，curl 把完整的绝对 URI（如 `http://域名:端口/路径`，实测 `absoluteUriReceived=True`）发给代理，**域名解析是由代理服务器去做的，本机 curl 的 `--resolve` 只在本机直连建连时使用，不会替远端代理解析域名** | 走代理时 `--resolve` 只影响「直连白名单（`--noproxy` 匹配到的主机）」的连接；对于必须走代理的目标，应确保代理解析域名，或在测试脚本里像本脚本一样让代理直接回包验证「请求确实到了代理」 |
| 明明给内网域名加了 `--noproxy`，但本机 curl 127.0.0.1 还是直连没走代理，无法测试代理转发到本机端口 | curl/libcurl 在读取环境变量 `NO_PROXY` 时可能带有默认 localhost/127.0.0.1 绕过（或系统代理设置绕过了本地地址），导致对 `127.0.0.1` 的代理测试自动直连目标 | 测试代理是否工作时不要凭「127.0.0.1 好像绕过了」猜：显式加 `--noproxy ""` 清空豁免名单强制走代理（本脚本第 1 步证明 127.0.0.1 代理可强制收到请求）；同时用 `curl --proxy-insecure` 或 `-k` 仅用于自签名 HTTPS 代理调试 |

## 进阶实战：代理绝对 URI、CONNECT 隧道（`-p`）与 `--noproxy` 8 组匹配矩阵实测

脚本在本地同时启动一个「目标 HTTP 服务」和一个「代理服务」——代理服务支持两种工作方式：普通 HTTP 代理收到绝对 URI 后直接回显「来自代理」（不转发给目标，这样目标命中数就能精确证明有没有绕过代理！），以及对 `CONNECT` 请求真实建立隧道转发字节。然后在干净的无代理环境变量下运行 curl 测出 8 组 `--noproxy` 规则矩阵与 `-p` 隧道绕过结果。

```python
import json
import os
import select
import socket
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

proxy_log = []
target_log = []


class TargetH(BaseHTTPRequestHandler):
    def do_GET(self):
        target_log.append(self.path)
        body = json.dumps({"via": "target", "path": self.path, "host": self.headers.get("Host")}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True

    def log_message(self, fmt, *args):
        pass


class ProxyH(BaseHTTPRequestHandler):
    def do_GET(self):
        proxy_log.append(("GET", self.path))
        body = json.dumps({"via": "proxy", "absoluteUriReceived": self.path.startswith("http://"), "reqTarget": self.path.split("/")[-1]}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True

    def do_CONNECT(self):
        proxy_log.append(("CONNECT", self.path))
        host, port = self.path.rsplit(":", 1)
        try:
            upstream = socket.create_connection(("127.0.0.1", int(port)), timeout=3)
        except OSError:
            self.send_response(502)
            self.end_headers()
            return
        self.send_response(200, "Connection Established")
        self.end_headers()
        self.connection.setblocking(False)
        upstream.setblocking(False)
        sockets = [self.connection, upstream]
        try:
            for _ in range(100):
                r, _, _ = select.select(sockets, [], [], 0.5)
                if not r:
                    break
                for s in r:
                    try:
                        data = s.recv(8192)
                    except BlockingIOError:
                        continue
                    if not data:
                        return
                    other = upstream if s is self.connection else self.connection
                    other.sendall(data)
        finally:
            try:
                upstream.close()
            except OSError:
                pass

    def log_message(self, fmt, *args):
        pass


target = ThreadingHTTPServer(("127.0.0.1", 0), TargetH)
proxy = ThreadingHTTPServer(("127.0.0.1", 0), ProxyH)
tport = target.server_address[1]
pport = proxy.server_address[1]
for srv in (target, proxy):
    threading.Thread(target=srv.serve_forever, daemon=True).start()

clean_env = {k: v for k, v in os.environ.items() if k.lower() not in ("http_proxy", "https_proxy", "all_proxy", "no_proxy", "ftp_proxy")}
proxy_url = f"http://127.0.0.1:{pport}"


def run_curl(extra_args, url):
    r = subprocess.run(["curl", "-sS", *extra_args, url], capture_output=True, text=True, encoding="utf-8", env=clean_env, timeout=15)
    data = json.loads(r.stdout) if r.returncode == 0 and r.stdout.strip() else None
    return r.returncode, data, r.stderr.strip()


try:
    rc, d1, _ = run_curl(["-x", proxy_url, "--noproxy", ""], f"http://fake.remote.test:{tport}/hello")
    print("via_proxy_absolute_uri:", f"exit={rc} via={d1['via']} absolute_uri={d1['absoluteUriReceived']} target_hits_so_far={len(target_log)}")
    assert rc == 0 and d1["via"] == "proxy" and d1["absoluteUriReceived"] is True and len(target_log) == 0

    rc, d2, _ = run_curl(
        ["-x", proxy_url, "--noproxy", "", "--resolve", f"fake.remote.test:{tport}:127.0.0.1"],
        f"http://fake.remote.test:{tport}/hello",
    )
    print("noproxy_empty_string_still_forces_proxy_for_all=", d2["via"] == "proxy")
    assert rc == 0 and d2["via"] == "proxy"

    matrix = [
        ("exact.test", ["--noproxy", "exact.test"], "target"),
        ("sub.exact.test", ["--noproxy", "exact.test"], "target"),
        ("notexact.test", ["--noproxy", "exact.test"], "proxy"),
        ("suffix.test", ["--noproxy", ".suffix.test"], "target"),
        ("a.suffix.test", ["--noproxy", ".suffix.test"], "target"),
        ("deep.a.suffix.test", ["--noproxy", ".suffix.test"], "target"),
        ("notsuffix.test", ["--noproxy", ".suffix.test"], "proxy"),
        ("exact.test", ["--noproxy", "*"], "target"),
    ]
    for host, np_args, expected_via in matrix:
        target_log.clear()
        rc, d, err = run_curl(["-x", proxy_url, *np_args, "--resolve", f"{host}:{tport}:127.0.0.1"], f"http://{host}:{tport}/m")
        actual = d["via"] if d else f"err:{rc}"
        print(f"noproxy_matrix host={host} noproxy_rule={np_args[1]} -> via={actual} (target_hits={len(target_log)})")
        assert rc == 0 and actual == expected_via, err

    proxy_log.clear()
    target_log.clear()
    rc_t, d_t, _ = run_curl(
        ["-p", "-x", proxy_url, "--resolve", f"tunnel.test:{tport}:127.0.0.1"],
        f"http://tunnel.test:{tport}/inside-tunnel",
    )
    print(f"proxytunnel_-p via CONNECT: exit={rc_t} via={d_t['via']} proxy_connect_log={proxy_log} target_log={target_log}")
    assert rc_t == 0 and d_t["via"] == "target" and len(proxy_log) >= 1 and proxy_log[0][0] == "CONNECT"

    connect_count_before = len([x for x in proxy_log if x[0] == "CONNECT"])
    rc_b, d_b, _ = run_curl(
        ["-p", "-x", proxy_url, "--noproxy", "tunnel.test", "--resolve", f"tunnel.test:{tport}:127.0.0.1"],
        f"http://tunnel.test:{tport}/bypass-connect",
    )
    connect_count_after = len([x for x in proxy_log if x[0] == "CONNECT"])
    print(f"proxytunnel_bypassed_by_noproxy: exit={rc_b} via={d_b['via']} new_connects_added={connect_count_after - connect_count_before}")
    assert rc_b == 0 and d_b["via"] == "target" and connect_count_after == connect_count_before

    print("ALL_ASSERTIONS_PASSED")
finally:
    target.shutdown()
    proxy.shutdown()
    target.server_close()
    proxy.server_close()
```

为了确认上面代码可直接复现，在 curl 8.23.0 (Windows) + 本地自建 HTTP 代理服务（支持绝对 URI 转发与 CONNECT 隧道）与目标回显服务 沙盒里完整跑了一次，退出码为 0，得到的输出是：

```text
via_proxy_absolute_uri: exit=0 via=proxy absolute_uri=True target_hits_so_far=0
noproxy_empty_string_still_forces_proxy_for_all= True
noproxy_matrix host=exact.test noproxy_rule=exact.test -> via=target (target_hits=1)
noproxy_matrix host=sub.exact.test noproxy_rule=exact.test -> via=target (target_hits=1)
noproxy_matrix host=notexact.test noproxy_rule=exact.test -> via=proxy (target_hits=0)
noproxy_matrix host=suffix.test noproxy_rule=.suffix.test -> via=target (target_hits=1)
noproxy_matrix host=a.suffix.test noproxy_rule=.suffix.test -> via=target (target_hits=1)
noproxy_matrix host=deep.a.suffix.test noproxy_rule=.suffix.test -> via=target (target_hits=1)
noproxy_matrix host=notsuffix.test noproxy_rule=.suffix.test -> via=proxy (target_hits=0)
noproxy_matrix host=exact.test noproxy_rule=* -> via=target (target_hits=1)
proxytunnel_-p via CONNECT: exit=0 via=target proxy_connect_log=[('CONNECT', 'tunnel.test:14787')] target_log=['/inside-tunnel']
proxytunnel_bypassed_by_noproxy: exit=0 via=target new_connects_added=0
ALL_ASSERTIONS_PASSED
```

结果全部量化且精确：第 1 步强制走代理时 `via=proxy`、`absolute_uri=True`（代理收到的请求路径是完整的 `http://fake.remote.test:...` 绝对地址），且目标服务器命中数 `target_hits_so_far=0`——目标服务一个请求都没收到，证明流量确实只到了代理。第 2 步 `--noproxy ""` 依然 `via=proxy`（空豁免名单让代理无绕过）。8 组矩阵完整跑出了现代 libcurl 的域名后缀边界规则：写 `exact.test` 放行 `exact.test` 和 `sub.exact.test` 但不放行 `notexact.test`；写 `.suffix.test` 放行 `suffix.test`、`a.suffix.test` 和 `deep.a.suffix.test` 但不放行 `notsuffix.test`；写 `*` 则全部直连。隧道部分：加 `-p`（`--proxytunnel`）访问 HTTP 地址时，代理真实收到了一条 `CONNECT tunnel.test:<端口>` 记录（`proxy_connect_log=[('CONNECT', ...)]`），随后 curl 通过这条 TCP 隧道从目标服务器拿到了 `via=target` 的响应（`target_log=['/inside-tunnel']`）；接着加 `--noproxy tunnel.test` 后再次请求，代理新增 CONNECT 连接数精确为 `0`（`new_connects_added=0`），流量直连到了目标。若你的内网服务同时要走 HTTP 和 HTTPS 代理，`--noproxy` 域名白名单对两种协议一视同仁（HTTP 用绝对 URI、HTTPS 用 CONNECT 隧道），按这个矩阵核对白名单即可。

## 方案对比与使用时机

配代理最容易出现「以为绕过了其实没绕过」或反过来；判断依据永远看代理服务器日志和实际连接目标。

- 公司代理环境下访问内网 Git/接口：把内网域名后缀写进 `--noproxy` 或 `NO_PROXY`（写裸域名如 `corp.internal` 就能覆盖全部子域），别靠改 hosts。
- 强制测试流量是否真过代理：加 `--noproxy ""` 清空豁免名单，并用自建代理或代理日志确认命中，不要拿 `127.0.0.1` 默认直连行为去猜。
- 需要临时完全绕开所有代理环境变量调试直连：用 `--noproxy "*"` 一次搞定，比在终端里逐个 unset 环境变量再恢复干净。
- 团队多成员长期共用代理规则：优先配系统/环境级 `NO_PROXY` 并写进项目 README；只在单次排障差异测试时才用命令行 `-x` 临时覆盖。
