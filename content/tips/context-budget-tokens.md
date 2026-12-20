---
title: '上下文：用 token 思维管理长文档输入'
slug: context-budget-tokens
summary: '中文 1 字≈1 token，大段日志/表格先压缩成要点再贴进对话。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-05-24
publishedAt: 2026-05-24
tags: ['prompt', 'token', '上下文']
draft: true
---

## 操作

粗算一下给模型的输入量：

- 英文约 4 个字符 ≈ 1 token，中文约 1~2 个汉字 ≈ 1 token；
- 贴入 200 KB 的日志相当于几十万 token——即使模型窗口塞得下，注意力和费用都吃不消。

省 token 三招：

1. 先脚本过滤（PowerShell `Select-String`）只留含关键词的行；
2. 去掉重复前缀（时间戳、PID、重复堆栈）；
3. 保留首尾样本 + 出错行前后 20 行（`-Context 20`）。

## 注意事项

- 上下文里塞满无关代码后，模型更容易忽略你最后提的要求。
