---
title: "netsh interface ip show config：看本机 IP 与 DNS"
slug: netsh-interface-show
summary: "netsh 列出每个网卡的 IP、网关、DHCP 状态，排查网络配置一目了然。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-23
publishedAt: 2026-09-23
tags: [网络, 排障, netsh]
draft: true
---

## 操作

```bat
netsh interface ip show config
```

比 `ipconfig` 多出 DHCP 状态、静态/动态标记，排查"为什么拿到 169.254 地址"很方便。

## 注意事项

- 169.254.x.x 表示 DHCP 失败，检查路由器或网线。
- 已实测：本机正常返回各接口配置。
