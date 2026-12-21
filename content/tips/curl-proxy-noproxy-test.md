---
title: 'curl -x 与 --noproxy：指定代理访问同时给内网域名开绕过白名单'
slug: curl-proxy-noproxy-test
summary: 'curl -x 指定代理后用 --noproxy 给指定域名开直连白名单，双服务实测。'
category: network-security
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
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
