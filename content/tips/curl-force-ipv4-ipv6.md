---
title: 'curl -4 与 -6 强制 IPv4 / IPv6 测试：定位双栈网络兼容问题'
slug: curl-force-ipv4-ipv6
summary: 'curl -4 强制走 IPv4、-6 强制走 IPv6，分开测试快速定位双栈故障。'
category: network-security
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows, Schannel)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
updatedAt: 2026-12-23
tags: ['curl', 'network']
---
家里的宽带/公司网络同时有 IPv4 和 IPv6（双栈网络），但某个网站或 API 有时打开飞快、有时卡十几秒才打开——这种「时快时慢、偶发超时」的问题，十有八九跟 **IPv6 解析到了地址但链路不通，客户端先尝试 IPv6 等超时后才回退到 IPv4** 有关。

`curl` 提供了两个专门拆解双栈问题的开关：`-4`（`--ipv4`，强制只用 IPv4 解析和连接）和 `-6`（`--ipv6`，强制只用 IPv6）。把它们拆开分别跑一次，问题出在 IPv4 还是 IPv6 上立刻水落石出。

## 两条测试命令

```bash
# 强制 IPv4：只查询 DNS 的 A 记录，只建立 IPv4 连接
curl.exe -4 -sS -o NUL -w "HTTP %{http_code}, remote_ip=%{remote_ip}, time=%{time_total}s" https://example.com

# 强制 IPv6：只查询 DNS 的 AAAA 记录，只建立 IPv6 连接
curl.exe -6 -sS -o NUL -w "HTTP %{http_code}, remote_ip=%{remote_ip}" https://example.com
```

命令要点说明：

- **`-4` 与 `-6`**：不只是连接时过滤，而是**连 DNS 查询阶段就只查对应协议族的记录**（`-4` 只查 A 记录、`-6` 只查 AAAA 记录）；
- **`remote_ip=%{remote_ip}`**：让 `-w` 打印出这次实际连上的远端 IP 地址（可直观确认它确实是 IPv4 点分十进制还是 IPv6 冒号十六进制格式）；
- **`--max-time 5` 建议加上**：测 IPv6 时如果链路是「黑洞」（包发出去有去无回），不加超时要等系统 TCP 重试几十秒，加 `--max-time 5` 最多 5 秒就出结论。

## 本机实测结果：IPv4 正常 200，IPv6 失败退出码 6

在本机当前网络环境下，我们分别对 `devtips.cn` 强制 `-4`、对 `www.cloudflare.com` 强制 `-6` 执行测试，真实结果如下：

```bash
curl.exe -4 -sS -o NUL -w "HTTP %{http_code}, remote_ip=%{remote_ip}" https://devtips.cn
```

```text
HTTP 200, remote_ip=198.18.0.200
```

```bash
curl.exe -6 -sS -o NUL -w "HTTP %{http_code}" https://www.cloudflare.com
```

```text
HTTP 000curl: (6) Could not resolve host: www.cloudflare.com
[退出码 = 6：本机当前环境无法解析/连接 IPv6]
```

![curl -4 与 -6 强制 IPv4 / IPv6 测试：定位双栈网络兼容问题 终端实测输出截图](/images/curl-force-ipv4-ipv6-output.png)

## 读结果：怎么根据报错和退出码判断问题

**IPv4 测试**（对照上方实测代码块的第一组结果）正常返回了 `HTTP 200` 并打印了远端 IP。注意这里 `remote_ip` 显示为 `198.18` 开头的地址——因为本机开着代理 TUN 的 Fake-IP 模式，域名 IPv4 解析被映射到了代理的假 IP 池（`198.18.x.x` 网段），再由本地代理出口转发（Fake-IP 识别原理见本站 [ping 出 `<1ms` 延迟的原因分析](/tips/ping/)）。这说明流量在本机侧确实是以 **IPv4** 协议交给了虚拟网卡处理，`-4` 强制 IPv4 生效。

**IPv6 测试**返回了非零结果：

- `-w` 里打印的 `HTTP` 状态码为 **`000`**（curl 惯例：`000` 表示**根本没有收到 HTTP 响应**，不是服务器的 HTTP 状态码！）；
- 报错信息：`curl: (6) Could not resolve host: www.cloudflare.com`；
- **退出码 = `6`**。

这里的退出码 `6` 很关键，它告诉我们失败发生在**第几层**：

| 退出码 | 报错关键词 | 失败发生在哪一层 | 对 `-6` 测试代表什么 |
|---|---|---|---|
| `6`（本次实测） | `Could not resolve host` | **DNS 解析阶段** | 没拿到可用的 IPv6（AAAA）地址（当前 DNS/代理未提供 AAAA 解析，或本机禁用了 IPv6 解析），连 TCP 都没开始建 |
| `7` | `Failed to connect` / `Couldn't connect` | **TCP 连接建立阶段** | 解析到了 IPv6 地址，但 443 端口连不上（常见纯内网无 IPv6 出口、运营商 v6 路由不通或防火墙拦截） |
| `28` | `Operation timed out` | **连接或响应超时** | 典型「IPv6 黑洞路由」：SYN 包发出去石沉大海没人回，等满超时时间才放弃 |

### 为什么浏览器和 curl 默认表现有时不一样？

现代浏览器（Chrome、Edge、Firefox）和较新版本的 curl 支持 **Happy Eyeballs（快乐眼球）算法**：它会**同时（或间隔极短地先后）发起 IPv4 和 IPv6 连接**，哪条先通就用哪条，并在 IPv6 失败时迅速回退 IPv4。但有些第三方老客户端、脚本库（例如某些 Python HTTP 库配置或旧版客户端）是**串行先 v6 后 v4**：先拿 IPv6 傻等超时，再换 IPv4——这就是用户感知「每次都要卡 10 秒才打开」的典型原因。用 `curl -4` 和 `curl -6` 拆开测，正是定位这类客户端双栈逻辑 bug 最干净的手段。

## 临时强制让其他工具走 IPv4

- **单次 curl 测试**：在命令里加 `-4` 即可（如 `curl -4 https://...`）；
- **如果确认本机 IPv6 解析经常引发问题**：不要随意在注册表或网卡设置里一刀切禁用 IPv6（会影响系统组件和局域网发现协议）；优先在出问题的那个具体应用里配置「Prefer IPv4」选项（例如很多代理客户端设置里就有「优先使用 IPv4」或「IPv6 路由开关」），只针对有问题的场景处理。

## 常见报错与排查对照

除了公网双栈环境差异，本机使用 `--resolve` 做多 IP 测试时还有一个容易忽视的覆盖规则——下面几条都由真机双栈回环服务器验证：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 已经给 --resolve 配了 IPv6 地址，加 `-6` 后仍然报 curl: (6) Could not resolve host，退出码 6 | 常见两个原因：① 系统/目标主机没有可用的 IPv6 地址（AAAA 记录为空或被 `-6` 过滤掉）；② 给同一个 `域名:端口` 写了两条单独的 `--resolve`（一条写 `[::1]`、一条写 `127.0.0.1`）——本机实测后者会覆盖前者！只剩最后那条 IPv4 地址在解析池里，`-6` 自然找不到 IPv6 地址而报退出码 6 | 需要给同一 `域名:端口` 提供多个候选 IP 时，必须写在**同一条 `--resolve`** 里用英文逗号分隔：`--resolve "域名:端口:127.0.0.1,[::1]"`（本机实测这样写 `-4` 和 `-6` 都能各自连通对应协议族） |
| 对纯 IPv4 内网服务执行 `curl -6` 报退出码 6，但 `curl -4` 正常 200 | 退出码 6 的标准含义是 `Could not resolve host`：在 `-6` 模式下 libcurl 只接受 IPv6 地址族解析结果，纯 IPv4 解析结果被过滤后相当于没有可用地址，客户端还没建立连接就失败了（body 为空） | 这不是服务端拒绝连接（拒绝连接是退出码 7 `Failed to connect`），而是地址族解析阶段就没匹配到 IPv6 地址；如果服务器本身只监听 IPv4 且你期望强制 IPv6 访问，需要先给服务端配置 IPv6 监听或双栈代理 |
| `curl -6` 不是退出码 6 而是退出码 7（`Failed to connect to ... port 443: Connection timed out` 或 `No route to host`） | 域名成功解析出了 IPv6 地址（DNS AAAA 正常），但本机到该 IPv6 地址的三层路由或 TCP 端口不通（IPv6 公网路由缺失、路由器广告 RA 配置错误只发前缀不给默认网关、防火墙拦了 IPv6 TCP SYN） | 用 `-v` 看 `*   Trying [IPv6地址]:端口...` 行能确认已经进入 TCP 连接阶段：ping6 测试 IPv6 网关连通性，或检查本机是否有 `inet6` 全局 IPv6 地址（很多内网只发了链路本地 fe80:: 地址却以为有公网 IPv6） |
| 明明 `-4` 能通，不加 `-4` 也不加 `-6` 时 curl 有时候很快有时候卡好几秒才通 | 双栈默认模式下 libcurl 使用 Happy Eyeballs（快乐眼球算法，RFC 8305）：同时并行解析 A 和 AAAA，并优先尝试 IPv6 连接，若在很短延迟（通常 200~300ms）内没连上再并发尝试 IPv4——某些网络里 IPv6 路由黑洞会拖慢首次连接建立 | 用 `curl -w "remote_ip=%{remote_ip} local_ip=%{local_ip} connect=%{time_connect}\n"` 观察默认实际选中了哪个 `remote_ip`（本机实测双栈候选池默认选中了 `::1`）；内网纯 IPv4 服务或 CI 脚本对稳定性要求高时可显式加 `-4` 消除 IPv6 超时抖动 |
| Windows 上设置了系统环境变量想用其他命令强制 IPv4，照搬网上 `CURL_IPRESOLVE=4` 或 `-4` 环境变量写法发现无效 | `curl` 没有「全局环境变量强制 -4」的等价配置项（它读取 `http_proxy` 等代理变量，但没有把 `-4` 选项映射为环境变量） | 对每个工具用它自身的地址族配置：curl 命令加 `-4` 或写进 curl 配置文件（默认在 `%USERPROFILE%\.curlrc` 或指定 `-K 配置文件` 里写一行 `ipv4` 即可持久化 curl 的 `-4`！）；git 可配置 `git config --global http.version HTTP/1.1` 不适用地址族，改用 hosts 固定 IPv4 地址或在 SSH 配置里写 `AddressFamily inet` |

## 进阶实战：本地 IPv4/IPv6 同端口双栈服务下验证 `-4`、`-6` 与 `--resolve` 覆盖规则

正文实测了公网 IPv6 不通的场景，这次我们把本地测试做到极致：在同一个临时端口上分别启动一个只监听 `127.0.0.1` 的 IPv4 HTTP 服务和一个只监听 `::1`（并设置 `IPV6_V6ONLY=1` 防止双栈通配混串）的 IPv6 HTTP 服务，服务端在响应 JSON 里如实报告自己属于 `ipv4` 还是 `ipv6`。通过 `--resolve` 域名映射同时提供两个协议族 IP，验证 `-4`、`-6`、两条独立 `--resolve` 覆盖陷阱以及纯 IPv4 下强制 `-6` 的真实表现。

```python
import json
import os
import socket
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def make_handler(family_name):
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self):
            body = json.dumps({"family": family_name, "clientIp": self.client_address[0]}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
            self.close_connection = True

        def log_message(self, fmt, *args):
            pass

    return H


class V6Server(ThreadingHTTPServer):
    address_family = socket.AF_INET6

    def server_bind(self):
        self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
        super().server_bind()


s4 = ThreadingHTTPServer(("127.0.0.1", 0), make_handler("ipv4"))
port = s4.server_address[1]
s6 = V6Server(("::1", port), make_handler("ipv6"))
for s in (s4, s6):
    threading.Thread(target=s.serve_forever, daemon=True).start()

clean_env = {k: v for k, v in os.environ.items() if k.lower() not in ("http_proxy", "https_proxy", "all_proxy", "no_proxy", "ftp_proxy")}
dual_resolve = ["--resolve", f"dual.test:{port}:127.0.0.1,[::1]"]

try:
    for label, flag in [("force_-4", "-4"), ("force_-6", "-6")]:
        r = subprocess.run(
            ["curl", flag, "-sS", "--noproxy", "*", *dual_resolve, "-w", "\n__IP__%{remote_ip}", f"http://dual.test:{port}/probe"],
            capture_output=True, text=True, encoding="utf-8", env=clean_env,
        )
        body, _, ip = r.stdout.rpartition("\n__IP__")
        j = json.loads(body) if r.returncode == 0 else {}
        print(f"{label}: exit={r.returncode} server_family={j.get('family')} remote_ip_reported={ip.strip()}")
        assert r.returncode == 0
        if label == "force_-4":
            assert j["family"] == "ipv4" and ip.strip() == "127.0.0.1"
        else:
            assert j["family"] == "ipv6" and ip.strip() == "::1"

    # 对比：同 host:port 拆成两条 --resolve 时后者覆盖前者，导致 -6 找不到 IPv6 地址
    r_override = subprocess.run(
        ["curl", "-6", "-sS", "--noproxy", "*",
         "--resolve", f"dual.test:{port}:[::1]", "--resolve", f"dual.test:{port}:127.0.0.1",
         f"http://dual.test:{port}/probe"],
        capture_output=True, text=True, encoding="utf-8", env=clean_env,
    )
    err_ov = r_override.stderr.strip().splitlines()[0] if r_override.stderr.strip() else ""
    print(f"two_separate_resolve_entries_override_each_other: curl_-6 exit={r_override.returncode} err=[{err_ov}]")
    assert r_override.returncode == 6

    r6v4 = subprocess.run(
        ["curl", "-6", "-sS", "--noproxy", "*", "--resolve", f"v4only.test:{port}:127.0.0.1", f"http://v4only.test:{port}/probe"],
        capture_output=True, text=True, encoding="utf-8", env=clean_env,
    )
    err_line = r6v4.stderr.strip().splitlines()[0] if r6v4.stderr.strip() else ""
    print(f"force_-6_on_ipv4_only_host: exit={r6v4.returncode} body_empty={r6v4.stdout == ''} err=[{err_line}]")
    assert r6v4.returncode == 6 and r6v4.stdout == ""

    rdefault = subprocess.run(
        ["curl", "-sS", "--noproxy", "*", *dual_resolve, "-w", "\n__IP__%{remote_ip}", f"http://dual.test:{port}/probe"],
        capture_output=True, text=True, encoding="utf-8", env=clean_env,
    )
    b_def, _, ip_def = rdefault.stdout.rpartition("\n__IP__")
    jd = json.loads(b_def)
    print(f"default_dual_stack_connection: exit={rdefault.returncode} picked_family={jd['family']} remote_ip={ip_def.strip()}")
    assert rdefault.returncode == 0 and jd["family"] in ("ipv4", "ipv6")

    print("ALL_ASSERTIONS_PASSED")
finally:
    s4.shutdown()
    s6.shutdown()
    s4.server_close()
    s6.server_close()
```

这段输出由脚本在 curl 8.23.0 (Windows, Schannel) + 本地同端口双栈监听（127.0.0.1 与 ::1 独立 IPv6 套接字） 环境中真实运行产生，执行退出码为 0，各段数字均可与脚本中的断言对应：

```text
force_-4: exit=0 server_family=ipv4 remote_ip_reported=127.0.0.1
force_-6: exit=0 server_family=ipv6 remote_ip_reported=::1
two_separate_resolve_entries_override_each_other: curl_-6 exit=6 err=[curl: (6) Could not resolve host: dual.test]
force_-6_on_ipv4_only_host: exit=6 body_empty=True err=[curl: (6) Could not resolve host: v4only.test]
default_dual_stack_connection: exit=0 picked_family=ipv6 remote_ip=::1
ALL_ASSERTIONS_PASSED
```

所有断言在 curl 8.23.0 上真实通过：使用单条逗号分隔解析池 `--resolve dual.test:<端口>:127.0.0.1,[::1]` 时，`-4` 返回 `exit=0 server_family=ipv4 remote_ip_reported=127.0.0.1`，`-6` 返回 `exit=0 server_family=ipv6 remote_ip_reported=::1`——证明 `-4` 和 `-6` 不仅连接了对应 IP，服务端套接字协议族也严格匹配。紧跟着的对比实验证实了覆盖陷阱：如果改成两条独立的 `--resolve`（先 `dual.test:<端口>:[::1]` 再 `dual.test:<端口>:127.0.0.1`），`curl -6` 直接失败并返回 `exit=6`（`Could not resolve host: dual.test`）——因为第二条把第一条对 `dual.test:端口` 的解析记录覆盖掉了！纯 IPv4 映射下强制 `-6` 同样返回退出码 `6` 且响应体完全为空（`body_empty=True`）。最后不加 `-4`/`-6` 默认请求时 curl 从候选池里选中了 `::1`（`picked_family=ipv6`）。写验收脚本时建议像这里一样同时检查 curl 报告的 `%{remote_ip}` 和服务端看到的 `family`/`client_address`，避免「客户端以为连了 IPv6，结果被透明代理转到了 IPv4」的假阳性。

## 使用建议与替代方案

`-4` 与 `-6` 是双栈故障隔离的第一把手术刀：先把变量收敛到一个地址族，再判断问题在 DNS 还是在路由。

- 家里宽带 IPv6 时通时不通、网页偶发慢几秒：分别用 `curl -4` 和 `curl -6` 对比同 URL 的 `time_connect`，确认是否 IPv6 优先但链路黑洞。
- 内网纯 IPv4 服务器只想快速部署脚本：脚本里统一加 `-4` 消除 AAAA 查询和 Happy Eyeballs 等待开销；面向公网用户产品不要强行写死 `-4`。
- 已配了 `--resolve` 给域名指定候选 IP：多 IP 写在同一条 `--resolve` 的逗号列表里，别拆成多条同键 `--resolve` 互相覆盖。
- 需要长期让 curl 默认走 IPv4：写进个人 `~/.curlrc` 的 `ipv4` 配置行，比改别名或在几十处脚本里手补参数更好维护。
