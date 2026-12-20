---
title: "net use：映射与查看网络共享盘"
slug: net-use
summary: "net use Z: \\\\NAS\\share 把共享目录映射成本地盘符。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-23
publishedAt: 2026-09-23
tags: [windows, 网络共享, 效率]
draft: true
---

## 操作

```bat
net use                          :: 查看当前映射
net use Z: \\NAS\share /persistent:yes
net use Z: /delete
```

## 注意事项

- 资源管理器运行在新会话，命令行映射的盘符 GUI 可能看不到（权限上下文不同）。
- 已实测：本机 `net use` 正常输出当前映射。
