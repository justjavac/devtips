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

## 本机实测真实输出

我们在本机（curl `8.23.0`）对本机起的测试服务执行了带计时格式的 curl 请求（写入临时文件统计下载字节数）：

```bash
curl -sS -o timing-body.txt \
  -w "http_code=%{http_code} dns=%{time_namelookup}s connect=%{time_connect}s ttfb=%{time_starttransfer}s total=%{time_total}s size=%{size_download}\n" \
  "http://127.0.0.1:13091/metrics"
```

本机真实输出（本机回环链路极快，时间单位是秒）：

```text
http_code=200 dns=0.000041s connect=0.000579s ttfb=0.001037s total=0.001222s size=70
```

可以看到这一行结果把请求的全貌讲清楚了：

- `http_code=200`：HTTP 响应状态码是 200（不用靠肉眼看输出找）；
- `dns=0.000041s`：DNS 解析只花了 **0.041 毫秒**（因为 `127.0.0.1` 是 IP 地址直接跳过域名查询；如果查域名会有几毫秒到几十毫秒）；
- `connect=0.000579s`：完成 TCP 三次握手花了约 **0.58 毫秒**；
- `ttfb=0.001037s`：从发起到收到**第一个响应字节**（Time To First Byte，首字节时间）用了约 **1.04 毫秒**；
- `total=0.001222s`：从开始到接收完整个响应一共 **1.22 毫秒**；
- `size=70`：下载的正文大小是 70 字节。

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
