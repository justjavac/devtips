---
title: "tracert：看数据包在哪一跳断了"
slug: tracert
summary: "tracert 逐跳显示路由与延迟，定位是家里断、运营商断还是远端断。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-28
publishedAt: 2026-10-28
tags: [网络, 排障, 入门]
draft: true
---

## 操作

```bat
tracert example.com
tracert -d 8.8.8.8     :: 不解析域名，速度快很多
```

## 注意事项

- 最后一跳全 `*` 且前几跳正常 = 出网或远端问题；第一跳就 `*` 查本机网卡/路由器。
- 已实测：本机 tracert -d 正常逐跳输出。
