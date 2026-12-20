---
title: "netsh：查看保存过的 WiFi 密码"
slug: netsh-wifi-password
summary: "netsh wlan show profile 名称 key=clear，本机连过的 WiFi 密码一键查回。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-22
publishedAt: 2026-09-22
tags: [windows, wifi, 排障]
draft: true
---

## 操作

```bat
netsh wlan show profiles                              :: 列出所有连过的 WiFi
netsh wlan show profile name="WiFi名称" key=clear     :: 查看密码
```

输出里的"关键内容"就是明文密码——新手机连家里 WiFi 不用翻路由器。

## 注意事项

- 仅显示本机保存过的网络；仅限查看自己的网络。
- 已实测：本机 show profiles 正常返回列表。
