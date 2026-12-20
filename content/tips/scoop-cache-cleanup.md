---
title: 'Scoop：清理旧版本应用与下载缓存'
slug: scoop-cache-cleanup
summary: 'scoop cleanup 删除旧版本目录，scoop cache rm 清安装包缓存，回收磁盘空间。'
category: dev-basics
tools: ['scoop']
toolVersion: 'Scoop 最新版'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['scoop', '磁盘清理', '包管理']
draft: true
---

## 操作

```powershell
scoop cleanup *         # 清理所有应用的旧版本（保留当前版本）
scoop cache show        # 查看下载缓存占了多少空间
scoop cache rm *        # 清空下载的安装包缓存
```

## 注意事项

- 清理只删旧版本目录和安装包缓存，不影响当前已装版本。
- 验证方式：Scoop 官方命令行文档核对。
