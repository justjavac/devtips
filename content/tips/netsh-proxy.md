---
title: "netsh winhttp：查看与设置系统级代理"
slug: netsh-proxy
summary: "netsh winhttp show proxy 看 WinHTTP 代理，命令行工具不走系统代理时用它。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-22
publishedAt: 2026-09-22
tags: [windows, 代理, 排障]
draft: true
---

## 操作

```bat
netsh winhttp show proxy
netsh winhttp import proxy source=ie     :: 把浏览器代理同步给 WinHTTP
```

## 注意事项

- WinHTTP 与浏览器代理是两套，git/winget 某些组件走 WinHTTP。
- 已实测：本机 show proxy 正常输出代理状态。
