---
title: '网络：ping -S 指定源地址测试双网卡路由'
slug: ping-source-interface
summary: '双网卡环境用 ping -S 指定出口网卡的 IP，判断走的是哪条路。'
category: network-security
tools: []
toolVersion: 'Windows 10 / 11'
verifiedAt: 2026-01-31
publishedAt: 2026-01-31
tags: ['网络', 'ping', '排障']
draft: true
---

## 操作

```bat
ping -S 192.168.1.104 8.8.8.8
```

`-S` 后面跟本机某块网卡的 IP，强制从该网卡发包。在同时插网线又连 WiFi、或挂了 VPN 时判断流量走向很实用。

## 注意事项

- 源 IP 写错会报"无法从源地址进行 ping 操作"。
- 已实测：本机用回环地址源 ping 正常返回。
