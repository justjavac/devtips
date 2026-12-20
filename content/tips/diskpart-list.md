---
title: "diskpart：查看物理磁盘信息"
slug: diskpart-list
summary: "diskpart 的 list disk / detail disk 看物理盘型号、大小、GPT/MBR。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-27
publishedAt: 2026-10-27
tags: [windows, 磁盘, 命令行]
draft: true
---

## 操作

```bat
diskpart
DISKPART> list disk
DISKPART> select disk 0
DISKPART> detail disk
DISKPART> exit
```

`list disk` 看所有物理盘，GPT 列带星号的就是 GPT 分区表。

## 注意事项

- 进去后别手滑执行 `clean`（会清空整块盘分区表）。
- 文档级验证：`diskpart` 需管理员权限启动，本机未执行。
