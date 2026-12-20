---
title: '排查"本机能连、外机连不上"本地服务'
slug: local-server-bind-address-check
summary: '服务只监听了 127.0.0.1 还是 0.0.0.0，决定局域网其他机器能不能访问。'
category: network-security
tools: []
toolVersion: 'Windows 10 / 11'
verifiedAt: 2026-08-28
publishedAt: 2026-08-28
tags: ['网络', '端口', '开发环境']
draft: true
---

## 操作

1. 先用命令查看监听地址（以 5173 端口为例）：

```powershell
Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq 5173 | Select-Object LocalAddress, LocalPort, OwningProcess
```

2. 看 `LocalAddress`：

- `127.0.0.1`：**只有本机能访问**，局域网手机打不开——需让服务监听 `0.0.0.0`（或指定局域网 IP）；
- `0.0.0.0` / `::`：已监听所有网卡，外部仍不通则去查防火墙入站规则。

## 注意事项

- 常见服务配置项：Vite 加 `--host 0.0.0.0`（或 `--host`）、Node 的 `server.listen(port, '0.0.0.0')`。
- 已实测：本机 `Get-NetTCPConnection -State Listen` 正常查询。
