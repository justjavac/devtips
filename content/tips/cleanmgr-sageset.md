---
title: "cleanmgr /sageset：把磁盘清理选项存成预设"
slug: cleanmgr-sageset
summary: "cleanmgr /sageset:n 保存清理选项，/sagerun:n 一键按预设执行，可挂计划任务。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-26
publishedAt: 2026-11-26
tags: [windows, 磁盘清理, 效率]
draft: true
---

## 操作

```bat
cleanmgr /sageset:1     :: 弹出选项框，勾好后存为预设 1
cleanmgr /sagerun:1     :: 以后按预设 1 静默执行清理
```

第一次设好选项，以后一行命令自动清；挂到计划任务就是定期自动清理。

## 注意事项

- `sageset` 只存选项不执行，`sagerun` 才执行。
- 清理系统文件（Windows Update 缓存等）需以管理员运行。
- 已实测：本机 `cleanmgr /sageset:1` 正常弹出选项界面。
