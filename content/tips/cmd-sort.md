---
title: "cmd：sort，给文本行排序"
slug: cmd-sort
summary: "sort /R 降序、/M 指定内存，日志和列表一键排序去重组合。"
category: terminal-shell
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-17
publishedAt: 2026-10-17
tags: [cmd, 入门, 效率]
draft: true
---

## 操作

```bat
sort names.txt            :: 升序排序
sort /R numbers.txt       :: 降序
dir /b | sort /R          :: 目录名倒序
```

## 注意事项

- sort 按字符编码排序，数字 10 会排在 2 前面，纯数字排序建议用 PowerShell。
- 已实测：本机 sort 输出正确。
