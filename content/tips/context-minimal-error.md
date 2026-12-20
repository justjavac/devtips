---
title: '上下文管理：贴报错时只贴"最小相关片段"'
slug: context-minimal-error
summary: '喂给 AI 的日志保留报错首尾、堆栈与请求参数，删掉无关噪音行。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-01-25
publishedAt: 2026-01-25
tags: ['prompt', '上下文', '排障']
draft: true
---

## 操作

贴日志按这个结构裁剪：

1. 命令原文（在什么目录、用什么参数执行的）；
2. 第一个报错（不是最后几行连锁反应的汇总）；
3. 完整调用栈里属于自己代码的那几行；
4. 环境信息（Node/OS 版本）。

## 注意事项

- 满屏几百行日志会让模型注意力分散，反而漏掉根因。
- 脱敏：Token、Cookie、内网 IP、客户数据在贴出去前先替换掉。
- 已实测：本机 PowerShell 过滤日志可用 `Select-String -Context`。
