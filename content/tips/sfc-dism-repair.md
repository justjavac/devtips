---
title: "sfc /scannow + DISM：系统文件损坏自救"
slug: sfc-dism-repair
summary: "sfc 扫系统文件，DISM 修组件库，Windows 莫名故障先跑这两条。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-12-04
publishedAt: 2026-12-04
tags: [windows, 系统修复, 救急]
draft: true
---

## 操作

```bat
sfc /scannow                                    :: 扫描并修复系统文件（管理员）
DISM /Online /Cleanup-Image /RestoreHealth      :: 修复组件库（管理员，联网）
```

推荐顺序：先 DISM 修组件库，再 sfc 修系统文件——很多"莫名其妙"的系统异常就此痊愈。

## 注意事项

- 两条都需要**管理员权限**；sfc 全扫约 5~15 分钟。
- DISM 修复需要联网下载正常组件。
- 文档级验证：命令语法经微软文档核对（需管理员，本机未执行）。
