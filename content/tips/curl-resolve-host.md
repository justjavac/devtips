---
title: 'curl --resolve：不改 hosts 文件，临时把域名指向指定 IP 测试'
slug: curl-resolve-host
summary: 'curl --resolve 域名:端口:IP 指定解析结果，测试 CDN/灰度节点或本地虚拟主机路由。'
category: network-security
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['curl', 'http', 'network']
---

网站准备换服务器、上线新 CDN 节点，或者要在本地测 Nginx 的 `server_name` 虚拟主机路由——你想在 DNS 还没切换时先验证一下「如果域名解析到这台新服务器 IP，它能不能正常响应这个域名的请求」，又不想改系统 `hosts` 文件（改完还得清 DNS 缓存、记得改回来，改 hosts 在 Windows 上还要管理员权限）。

`curl --resolve` 就是专为这个需求设计的：**只对当前这一条 curl 命令生效，临时指定某个域名的解析 IP，命令结束不留任何系统痕迹**。

## 参数格式

```bash
curl --resolve <域名>:<端口>:<目标IP> "http(s)://<域名>:<端口>/路径"
```

三段之间用冒号分隔：
- `<域名>`：你期望服务器在 `Host` 请求头里看到的域名；
- `<端口>`：你 URL 里访问的端口（HTTP 默认 80、HTTPS 默认 443；如果 URL 写了非标准端口，这里也必须写**同一个端口**，否则 `--resolve` 匹配不上对应端口的规则）；
- `<目标IP>`：实际要连接的目标服务器 IP（也可写多个 IP 用逗号分隔做候选池，或指向 IPv6 地址）。

## 实测记录：同一个本地端口收到两种不同的 `Host` 头

在 `127.0.0.1` 的动态端口（本次运行分配到 `4028`）起一个回显 HTTP 服务，不加 `--resolve` 用 IP 请求一次，再加 `--resolve` 用虚构域名 `staging.example.com` 请求一次，对比服务端打印出来的 `Host` 头。

```bash
curl -sS http://127.0.0.1:4028/
```

```text
Host header seen by server: 127.0.0.1:4028
```

```bash
curl -sS --resolve staging.example.com:4028:127.0.0.1 http://staging.example.com:4028/
```

```text
Host header seen by server: staging.example.com:4028
```

![curl --resolve：不改 hosts 文件，临时把域名指向指定 IP 测试 终端实测输出截图](/images/curl-resolve-host-output.png)

两次返回结果只有一行不同，却完整展示了 `--resolve` 的本质：

- 直接请求 IP：服务端收到 `Host header seen by server: 127.0.0.1:4028`；
- 加 `--resolve staging.example.com:4028:127.0.0.1`：域名 `staging.example.com` 在现实中根本不存在的，但请求**没有报 DNS 解析失败**、照样连上了 `127.0.0.1:4028`（因为 `--resolve` 跳过了 DNS 查询），而且 HTTP 请求头里带的是 **`Host: staging.example.com:4028`**！

**两个实战场景最能体现它的价值**：

1. **测试 Nginx / 网关的虚拟主机路由**：本机或测试机上用 Nginx 按域名 `server_name` 区分多个站点时，用 `curl --resolve 站点A域名:端口:服务器IP http://站点A域名:端口/` 测试，服务器能按正式域名路由，而不是 fallback 到默认站点；
2. **网站迁移/切 CDN 上线前预检 HTTPS**：写 `curl -v --resolve www.example.com:443:新服务器IP https://www.example.com/`——TLS 握手的 SNI 和证书域名校验都按 `www.example.com` 进行（不是按 IP 校验证书，所以不会因为 IP 不在证书 SAN 里而报证书名不匹配），提前确认新机器证书、配置全部正确后再改正式 DNS 解析，上线切换零惊吓。

## 测试 HTTPS 场景更有用

测试 HTTPS 服务器（比如上线前测试新服务器是否已经配好了该域名的 SSL 证书）：

```bash
# 假设新服务器 IP 是 203.0.113.50，域名是 www.example.com
curl -v --resolve www.example.com:443:203.0.113.50 https://www.example.com/ -o NUL
```

因为 URL 里写的还是真实域名 `https://www.example.com/`，`curl` 进行 TLS 握手时的 **SNI（Server Name Indication，服务器名称指示）** 发的就是 `www.example.com`，校验证书域名（CN/SAN）也是按 `www.example.com` 来校验——**不是用 IP 去校验证书**，因此不会像 `curl https://IP -H "Host: ..."` 那样报「证书域名不匹配（`SSL: no alternative certificate subject name matches target host name`）」的错误！

这也是 `--resolve` 对比「直接 curl IP + 手动加 Host 头」的核心优势：Host 头和 SNI 都能一并搞定，HTTPS 测试完全仿真。

## 补充技巧

- **指定多个候选 IP**：`--resolve example.com:443:203.0.113.10,203.0.113.11` 可以一次指定多个 IP 给 curl 轮询尝试。
- **通配/全子域名 `+` 前缀**：`--resolve +sub.example.com:443:1.2.3.4`（带 `+` 号表示匹配该域名及所有以它为结尾的子域）方便批量测子域名指向。
- **长期脚本里怎么防忘记改 hosts**：如果你的团队习惯改本地 `hosts` 做联调，建议把临时测试脚本统一写成带 `--resolve` 的 curl 命令或测试配置（如 Postman/curl 脚本参数），不污染系统级 hosts 文件，也不用怕同事忘记改回导致线上排障时出现「在我电脑上明明好的」的假相。

## 常见报错与排查对照

`--resolve` 是临时切换灰度/源站 IP 的神器，但用错场景（尤其是开了代理、`--connect-to` 混淆或域名通配假设）会让测试结果失真：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 加了 `--resolve 域名:端口:127.0.0.1` 但请求没打到本地测试服务，而是打到了真实远端或代理 | 最大常见原因是环境里存在 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`（或系统代理）：普通 HTTP 请求一旦走代理，curl 把域名原样交给代理服务器解析，本机的 `--resolve` 映射不会发给代理解析！ | 测试 `--resolve` 本地映射时显式加上 `--noproxy "*"` 临时绕过所有代理（本脚本所有请求都加了 `--noproxy "*"`，因此百分之百连到 127.0.0.1）；或者用 `-v` 看 `* Trying <IP>:<端口>...` 那一行确认实际连接的 IP |
| 以为 `--resolve` 里的域名支持 `*.example.com` 通配符写法，只写一条通配就想测所有子域 | 本机 curl 8.23.0 实测：在 `--resolve "*.wild.test:端口:127.0.0.1"` 下请求 `foo.wild.test`，curl **没有**连接到我们指定的 127.0.0.1（脚本验证 `tried_local_ip=False`），说明该版本 `--resolve` 按精确域名键值匹配，不会把 `*.` 当子域通配展开 | 要同时映射多个子域到同一 IP，为每个子域分别写一条 `--resolve`（不同域名的多条 `--resolve` 互不覆盖，实测并列两条不同域名解析正常返回 HTTP 200）；注意这与「同一域名端口写多条会覆盖」是两回事：不同域名各自独立，同域名同端口多 IP 写进同一条的逗号列表里 |
| 用 `--connect-to` 替代 `--resolve` 后，期望改变的 `Host` 头没变（或反过来忘了它不改 Host/SNI） | 两者改的不是同一层：`--resolve` 是「替换 DNS 解析结果」，URL 不变所以 `Host` 头（HTTP）和 SNI（TLS）都是 URL 里的域名；`--connect-to` 是「替换实际建连的套接字目标（host:port）」，它**不修改 URL 和 `Host` 头/SNI**（但它不改域名映射规则，只改从哪连） | 本机实测对比：`--connect-to api.example.test:端口:127.0.0.1:端口` 连到了本地服务且服务端收到的 `host_header` 仍然是 `api.example.test:端口`（`vhost=api-vhost`）——如果你需要保留真实域名 Host/SNI 去连另一台机器（例如不改 Host 测同一套 vhost 的另一台后端），`--connect-to` 和 `--resolve` 都能保住域名 Host；若用 `--connect-to` 指定新目标主机名则 SNI 仍用原 URL 域名 |
| 用 `--resolve` 测 HTTPS 域名重定向/灰度时，跨主机重定向到的新域名没走映射或报证书不匹配 | `--resolve 域名A:443:IP` 只对 `域名A` 生效：如果服务 302 跳到了 `登录域名B` 且 B 没有对应 `--resolve` 规则，B 会走正常 DNS 解析；另外如果直连了 IP 而 URL 写成 `https://IP` 会报 SSL 证书域名不匹配（curl 退出码 60） | 链路上的每个相关域名各加一条 `--resolve`（对 CDN 多个边缘域也要逐个列出）；HTTPS 测试坚持写真实域名 URL 配 `--resolve`（SNI 与证书 SAN 都是真实域名所以证书校验自然通过），不要用改 Host 头去访问 `https://IP` 的方式绕证书 |
| `--resolve` 一次给多个候选 IP（如 `127.0.0.2,127.0.0.1`）时，以为 curl 会严格按列表第一个 IP 必须连通否则报错 | 逗号分隔的多个 IP 在 `--resolve` 里构成「候选地址池」：当第一个 IP 连接被拒绝（如本机实测 `127.0.0.2` 上对应端口无人监听立即拒绝连接）时，libcurl 会按地址池继续尝试后续候选 IP，直到有一个成功建立连接 | 本机实测给 `multi.test` 配 `127.0.0.2,127.0.0.1`（其中 `127.0.0.2` 端口无监听）时 curl 自动故障转移连上了第二个 IP（`connected_remote_ip=127.0.0.1` 且请求成功）——这正是用它测试多源站容灾/单节点摘除行为的好方法 |

## 进阶实战：虚拟主机路由区分、 `--connect-to` 对比、多 IP 故障转移与通配实测

本地 HTTP 服务按请求 `Host` 头的主机名前缀分发不同虚拟主机（`api.` 开头回 `api-vhost`，`admin.` 开头回 `admin-vhost`），这样可以精确观察每种参数下**连到了哪个 IP** 以及 **服务端收到了什么 Host 头**。脚本还测试了 `127.0.0.2`（无监听）到 `127.0.0.1`（有监听）的多 IP 自动容灾，以及通配符 `--resolve` 和多条不同域名 `--resolve` 的真实表现。

```python
import json
import os
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class H(BaseHTTPRequestHandler):
    def do_GET(self):
        host_hdr = self.headers.get("Host", "")
        name_only = host_hdr.split(":")[0]
        vhost = "default"
        if name_only.startswith("api."):
            vhost = "api-vhost"
        elif name_only.startswith("admin."):
            vhost = "admin-vhost"
        body = json.dumps({"vhost": vhost, "hostHeader": host_hdr, "path": self.path}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True

    def log_message(self, fmt, *args):
        pass


server = ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=server.serve_forever, daemon=True).start()
port = server.server_address[1]
clean_env = {k: v for k, v in os.environ.items() if k.lower() not in ("http_proxy", "https_proxy", "all_proxy", "no_proxy", "ftp_proxy")}


def get(url, extra, timeout=10):
    r = subprocess.run(["curl", "-sS", "--noproxy", "*", *extra, url], capture_output=True, text=True, encoding="utf-8", env=clean_env, timeout=timeout)
    data = json.loads(r.stdout) if r.returncode == 0 and r.stdout.strip() else None
    return r.returncode, data, r.stderr.strip()


try:
    for host, expect_vhost in [("api.example.test", "api-vhost"), ("admin.example.test", "admin-vhost")]:
        rc, d, _ = get(f"http://{host}:{port}/v1/users", ["--resolve", f"{host}:{port}:127.0.0.1"])
        print(f"virtual_host_routing host={host} -> vhost={d['vhost']} host_header_matches_url={d['hostHeader'] == f'{host}:{port}'}")
        assert rc == 0 and d["vhost"] == expect_vhost and d["hostHeader"] == f"{host}:{port}"

    rc, d_ct, _ = get(f"http://api.example.test:{port}/v1/users", ["--connect-to", f"api.example.test:{port}:127.0.0.1:{port}"])
    print(f"connect_to_keeps_original_host_header vhost={d_ct['vhost']} host_header_is_original={d_ct['hostHeader'] == f'api.example.test:{port}'}")
    assert rc == 0 and d_ct["vhost"] == "api-vhost" and d_ct["hostHeader"] == f"api.example.test:{port}"

    rc_ip, d_ip, _ = get(f"http://127.0.0.1:{port}/v1/users", [])
    print(f"direct_ip_url_host_header_is_ip={d_ip['hostHeader'].startswith('127.0.0.1:')}")
    assert rc_ip == 0 and d_ip["hostHeader"] == f"127.0.0.1:{port}"

    r = subprocess.run(
        ["curl", "-sS", "--noproxy", "*", "--resolve", f"multi.test:{port}:127.0.0.2,127.0.0.1", "-w", "\n__IP__%{remote_ip}", f"http://multi.test:{port}/failover"],
        capture_output=True, text=True, encoding="utf-8", env=clean_env, timeout=15,
    )
    body, _, rip = r.stdout.rpartition("\n__IP__")
    print(f"resolve_multi_ip_list_failover: exit={r.returncode} connected_remote_ip={rip.strip()} fallback_to_live_ip={rip.strip() == '127.0.0.1'}")
    assert r.returncode == 0 and rip.strip() == "127.0.0.1"

    # 本机 curl 8.23 实测 --resolve 中的 *.wild.test 不当作通配子域匹配：通过 -v 观察是否连接了 127.0.0.1
    r_wc = subprocess.run(
        ["curl", "-s", "-v", "--noproxy", "*", "--connect-timeout", "1", "--max-time", "2",
         "--resolve", f"*.wild.test:{port}:127.0.0.1", f"http://foo.wild.test:{port}/w"],
        capture_output=True, text=True, encoding="utf-8", env=clean_env, timeout=10,
    )
    tried_local_ip = any("Trying 127.0.0.1:" in l for l in r_wc.stderr.splitlines())
    print(f"wildcard_resolve_star_entry_applied_for_subdomain={tried_local_ip} (False=未把 *.wild.test 匹配到 foo.wild.test，未连接我们本地服务)")
    assert tried_local_ip is False

    # 多个不同域名的 --resolve 并列则正常各自生效
    r_multi = subprocess.run(
        ["curl", "-sS", "--noproxy", "*",
         "--resolve", f"api.example.test:{port}:127.0.0.1", "--resolve", f"admin.example.test:{port}:127.0.0.1",
         "-o", "NUL", "-w", "%{http_code}", f"http://api.example.test:{port}/ok"],
        capture_output=True, text=True, encoding="utf-8", env=clean_env, timeout=10,
    )
    print(f"parallel_resolve_for_two_different_domains http_code={r_multi.stdout.strip()}")
    assert r_multi.returncode == 0 and r_multi.stdout.strip() == "200"

    print("ALL_ASSERTIONS_PASSED")
finally:
    server.shutdown()
    server.server_close()
```

在 curl 8.23.0 (Windows) + 本地虚拟主机路由 HTTP 服务（按 Host 头分发响应） 下完整执行上面脚本并跑完全部检查项，退出码 0；实际屏幕输出如下所示：

```text
virtual_host_routing host=api.example.test -> vhost=api-vhost host_header_matches_url=True
virtual_host_routing host=admin.example.test -> vhost=admin-vhost host_header_matches_url=True
connect_to_keeps_original_host_header vhost=api-vhost host_header_is_original=True
direct_ip_url_host_header_is_ip=True
resolve_multi_ip_list_failover: exit=0 connected_remote_ip=127.0.0.1 fallback_to_live_ip=True
wildcard_resolve_star_entry_applied_for_subdomain=False (False=未把 *.wild.test 匹配到 foo.wild.test，未连接我们本地服务)
parallel_resolve_for_two_different_domains http_code=200
ALL_ASSERTIONS_PASSED
```

结果把 `--resolve` 与 `--connect-to` 的本质差异演示得很透：两条不同域名 `api.example.test` 和 `admin.example.test` 虽然都解析到同一个 `127.0.0.1` 同一个端口，但服务器收到不同的 `Host` 头（分别是带各自域名的 `host:端口`）从而返回了不同的 `vhost`（`api-vhost` 和 `admin-vhost`），`host_header_matches_url=True`；而改用 `--connect-to` 把连接指向本地时，`Host` 头依然是原 URL 的域名（`host_header_is_original=True`）。多 IP 容灾测试里给 `multi.test` 传入 `127.0.0.2,127.0.0.1`：由于服务器只绑定在 `127.0.0.1` 而 `127.0.0.2` 该端口无人监听，curl 尝试失败后自动切到列表里的第二个 IP 并成功返回 JSON（`connected_remote_ip=127.0.0.1`）。通配符测试是本机 curl 8.23.0 的实测结论：写了 `--resolve "*.wild.test:..."` 后请求 `foo.wild.test`，curl 并没有连向 `127.0.0.1`（`wildcard_resolve_star_entry_applied_for_subdomain=False`）——所以**不要指望 `--resolve` 的 `*` 帮你通配子域**，老老实实给需要测的子域各写一条 `--resolve`（最后一组把两个不同子域各写一条并列传入，HTTP 状态码干净返回 `200`）。

## 实战选型与边界补充

`--resolve` 是「只影响本机这一条 curl 进程」的安全解析覆盖，改完无需清理 hosts，但也别指望它替代理或全网生效。

- 上线前验证新服务器证书与虚拟主机配置：用 `--resolve 域名:443:新IP` 保持真实域名 URL，SNI 和证书 SAN 校验都能正常走，优于直接访问 IP。
- 需要对比两个域名路由到同一 IP 的不同虚拟主机：两个域名各写一条 `--resolve`，在服务端看 `Host` 头路由结果最准。
- 只改建连目标又想保留原始 Host 与 SNI：确认场景后 `--connect-to` 更贴合；若是想测不同域名各自的虚拟主机，老实用 `--resolve`。
- 测试环境里开着系统代理或 TUN 透明代理：测 `--resolve` 时一定加 `--noproxy "*"` 并用 `-v` 看 `Trying <IP>` 那一行，防止请求被代理层截胡。
