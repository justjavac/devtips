---
title: "cmd：mkdir 与 rd，建目录和删目录"
slug: cmd-mkdir-rd
summary: "mkdir 建目录、rd 删空目录，/s 连内容递归删除，谨慎使用。"
category: terminal-shell
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-16
publishedAt: 2026-10-16
tags: [cmd, 入门, 文件管理]
draft: true
---

## 操作

```bat
mkdir a\b\c          :: 一次性建多级目录
rd empty             :: 删空目录
rd /s /q non-empty   :: 递归删除目录及内容（无确认提示）
```

## 注意事项

- `rd` 同样**不进回收站**，/s 之前先看清路径。
- 已实测：本机 mkdir 多级与 rd 清理均正常。
