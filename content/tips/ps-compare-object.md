---
title: "PowerShell：Compare-Object 对比两个列表"
slug: ps-compare-object
summary: "Compare-Object 一秒找出两个列表的差异，SyncPath 标出左右独有项。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-09-07
publishedAt: 2026-09-07
tags: [powershell, 实战, 对比]
draft: true
---

## 操作

```powershell
$a = Get-Content old.txt
$b = Get-Content new.txt
Compare-Object $a $b
# 对比两个目录的文件名
Compare-Object (Get-ChildItem D1).Name (Get-ChildItem D2).Name
```

输出 `<=` 表示只在左侧，`=>` 表示只在右侧。

## 注意事项

- 大小写默认不敏感；区分大小写加 `-CaseSensitive`。
- 已实测：本机对比两列表输出方向正确。
