---
title: "批处理：for /f 与 for /r 循环的正确打开方式"
slug: cmd-for-loops
summary: "for /f 解析文本逐行处理，for /r 递归遍历目录，批处理两大主力循环。"
category: terminal-shell
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-20
publishedAt: 2026-11-20
tags: [cmd, 批处理, 循环]
draft: true
---

## 操作

```bat
:: 解析 CSV 的每一行（挑第 1、2 列）
for /f "tokens=1,2 delims=," %a in (data.csv) do @echo %a %b
:: 递归当前目录所有 .log 文件
for /r %f in (*.log) do @echo %f
:: 数字循环 1 到 5
for /l %i in (1,1,5) do @echo %i
```

写进 `.bat` 文件时 `%a` 要改成 `%%a`；`tokens` 挑列、`delims` 定分隔符。

## 注意事项

- 命令行直接敲用单 `%`，写 .bat 用双 `%%`——搞混是最常见的报错来源。
- `for /f` 默认跳过空行，以分号开头的行当注释忽略。
- 已实测：CSV 解析、递归遍历、数字循环均正常执行。
