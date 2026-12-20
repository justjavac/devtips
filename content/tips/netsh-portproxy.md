---
title: "netsh interface portproxy：本机端口转发"
slug: netsh-portproxy
summary: "show all 看端口转发规则，add 把本机端口转给内网另一台机器。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-12-19
publishedAt: 2026-12-19
tags: [windows, 网络, 端口转发]
draft: true
---

## 操作

```bat
netsh interface portproxy show all
netsh interface portproxy add v4tov4 listenport=8080 connectaddress=192.168.1.50 connectport=80
```

## 注意事项

- 需要管理员权限；删规则用 `netsh interface portproxy delete v4tov4 listenport=8080`。
- 已实测：本机 show all 正常输出（当前无规则）。
