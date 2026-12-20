---
title: "ping：测连通性与延迟"
slug: ping
summary: "ping -t 持续测、-n 指定次数、-l 指定包大小，判断断流丢包第一步。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-28
publishedAt: 2026-10-28
tags: [网络, 排障, 入门]
---

## 操作

```bat
ping 192.168.1.1          :: 默认发 4 个包
ping -n 10 8.8.8.8        :: 发 10 个
ping -t 192.168.1.1       :: 持续 ping，Ctrl+C 停止
```

## 注意事项

- 延迟高看 RTT，丢包率高查线材/信号；对方禁 ping 时超时不代表机器死。
- 已实测：本机 ping 回环地址正常返回。
