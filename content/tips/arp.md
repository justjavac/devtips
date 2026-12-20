---
title: "arp -a：看 IP 与 MAC 地址的对应表"
slug: arp
summary: "arp -a 列出局域网内 IP-MAC 映射，排查 IP 冲突与网关异常。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-29
publishedAt: 2026-10-29
tags: [网络, arp, 排障]
---

## 操作

```bat
arp -a               :: 列出所有接口的 ARP 缓存
```

看默认网关（通常是 .1）对应的 MAC 地址是否固定；同一 IP 对应多个 MAC，多半是局域网 IP 冲突。

## 注意事项

- 清理缓存 `netsh interface ip delete arpcache`（需管理员）。
- 已实测：本机 `arp -a` 正常输出缓存表。
