---
title: "route print：看路由表"
slug: route-print
summary: "route print 列出本机路由，排查双网卡/VPN 下流量走错出口。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-29
publishedAt: 2026-10-29
tags: [网络, 路由, 排障]
draft: true
---

## 操作

```bat
route print              :: 查看 IPv4/IPv6 路由表
route print -4           :: 只看 IPv4
```

重点看 `0.0.0.0`（默认网关）和 `跃点数`（Metric 越小优先级越高）。双网卡或开 VPN 后上不了网，先查默认路由。

## 注意事项

- 改路由用 `route add/delete`，需管理员。
- 已实测：本机 `route print -4` 正常输出路由表。
