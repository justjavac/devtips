---
title: "netsh advfirewall：查看防火墙当前状态"
slug: netsh-firewall-show
summary: "netsh advfirewall show allprofiles 看三个配置文件防火墙开关，异常排查第一步。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-12-15
publishedAt: 2026-12-15
tags: [windows, 防火墙, 安全]
draft: true
---

## 操作

```bat
netsh advfirewall show allprofiles
netsh advfirewall show currentprofile
```

## 注意事项

- 域/专用/公用三个配置文件可分别开关，远程办公先确认当前网络配置文件。
- 已实测：本机命令正常返回防火墙状态。
