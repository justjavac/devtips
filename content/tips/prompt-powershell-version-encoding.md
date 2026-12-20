---
title: '提示词：写 PowerShell 脚本必须交代版本与编码'
slug: prompt-powershell-version-encoding
summary: '让 AI 写 PS 脚本先说明目标 5.1 还是 7，以及文件编码与执行策略。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['prompt', 'powershell', '开发']
draft: true
---

## 操作

Windows 上让 AI 写脚本前加这段约束，能减少 80% 的"我这跑不了"：

> 目标环境：Windows 11，Windows PowerShell 5.1（系统自带，未装 PowerShell 7）。不要用 `??`、`?.`、`ForEach-Object -Parallel`、`-AsHashtable` 等 PS7 专属语法。含中文的 `.ps1` 文件请以 UTF-8 with BOM 保存（5.1 对无 BOM UTF-8 中文会按 GBK 误读）。脚本失败时必须非零退出码退出。

## 注意事项

- PS 5.1 把无 BOM 的 UTF-8 中文脚本当 ANSI 读导致乱码，是 Windows 上的大坑。
