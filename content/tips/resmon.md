---
title: "resmon：资源监视器，查文件被谁占用"
slug: resmon
summary: "resmon 的 CPU 关联句柄一搜便知谁锁着文件，U 盘/文件夹删不掉必用。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-03
publishedAt: 2026-09-03
tags: [windows, 排障, 进程]
draft: true
---

## 操作

```bat
Win + R → resmon.exe
```

1. 打开"CPU"选项卡；
2. 在"关联的句柄"搜索框输入文件名或目录名；
3. 立刻列出占用它的进程，右键可结束。

## 注意事项

- 比第三方 Unlocker 干净，系统自带不用装软件。
- 已实测：本机 resmon.exe 文件存在（文档级验证）。
