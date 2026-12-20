---
title: "getmac：查网卡物理地址"
slug: getmac
summary: "getmac /v 列出所有网卡 MAC 地址，连 WiFi 看连接状态。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-01
publishedAt: 2026-09-01
tags: [windows, 网络, 硬件]
draft: true
---

## 操作

```bat
getmac
getmac /v     :: 详细模式，带连接名与状态
```

## 注意事项

- 开了"随机硬件地址"（随机 MAC）时，显示的是当前生效的虚拟 MAC。
- 已实测：本机 getmac 正常返回网卡地址列表。
