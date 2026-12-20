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
