---
title: 'curl --resolve：不改 hosts 文件，临时把域名指向指定 IP 测试'
slug: curl-resolve-host
summary: 'curl --resolve 域名:端口:IP 指定解析结果，测试 CDN/灰度节点或本地虚拟主机路由。'
category: network-security
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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

## 本机实测：Host 头怎么变化的

原理听起来抽象，我们直接在本机用真实请求验证它。在 `127.0.0.1` 的动态端口 `1755` 上起一个简单 HTTP 服务，服务返回收到的 `Host` 请求头（`hostHeader`）和真实来源 IP（`remoteIp`）：

### 对照组：直接按 IP 访问（不用 `--resolve`）

```bash
curl -sS "http://127.0.0.1:1755/check"
```

本机真实返回（服务器收到的 Host 头是 IP 和端口）：

```json
{"hostHeader":"127.0.0.1:1755","url":"/check","remoteIp":"127.0.0.1"}
```

### 实验组：加 `--resolve` 用自定义域名访问

```bash
curl -sS --resolve "myapp.internal:1755:127.0.0.1" "http://myapp.internal:1755/check"
```

本机真实返回：

```json
{"hostHeader":"myapp.internal:1755","url":"/check","remoteIp":"127.0.0.1"}
```

对比两条返回就能完全理解 `--resolve` 做了什么：

1. **连接的目标 IP 被指定成了 `127.0.0.1`**（`remoteIp` 显示连接确实建立在本机回环上），完全没有去 DNS 服务器查询 `myapp.internal` 这个域名（现实中它根本不存在，普通 curl 会报 DNS 解析失败 `exit code 6`，这里加 `--resolve` 后直接成功）；
2. **HTTP 请求里的 `Host` 请求头正确带上了 `myapp.internal`**（`hostHeader` 是 `"myapp.internal:1755"`）——服务器基于 `Host` 头做虚拟主机分发的 Nginx / Caddy / 网关，看到的就是这个正式域名，从而能正确路由到对应站点配置，而不是 fallback 到 IP 默认页！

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
