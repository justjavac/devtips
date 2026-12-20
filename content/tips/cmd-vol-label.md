---
title: "cmd：vol 与 label，查看和修改卷标"
slug: cmd-vol-label
summary: "vol 看盘符卷标，label 改卷标，U 盘插上一眼认出用途。"
category: terminal-shell
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-18
publishedAt: 2026-10-18
tags: [cmd, 入门, 磁盘]
draft: true
---

## 操作

```bat
vol C:               :: 查看 C 盘卷标与序列号
label D: Backup      :: 把 D 盘卷标改为 Backup
```

## 注意事项

- 修改卷标通常需要管理员权限。
- 已实测：本机 `vol C:` 正常返回卷标信息。
