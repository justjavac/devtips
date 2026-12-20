---
title: 'curl -w 一行命令测出 DNS、连接、首字节与总耗时'
slug: curl-write-out-timing
summary: '用 curl -w 一条命令输出状态码、DNS、建连、首字节与总耗时。'
category: dev-basics
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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
