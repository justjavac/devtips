---
title: '对话历史太长怎么办：滑动窗口与摘要压缩'
slug: llm-api-history-truncation
summary: '按轮数截断要保留最近几轮完整对话，别把 tool 消息和它的 tool_calls 拆开。'
category: llm-dev
tools: []
toolVersion: 'OpenAI 兼容 API'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['LLM', '上下文', '成本']
draft: true
---

## 操作

裁剪 `messages` 时守住一个铁律：**assistant 消息里带了 tool_calls，就必须紧跟对应的全部 tool 响应消息**，否则 API 直接报 400。

安全做法：以"用户消息"为边界切块，只保留最近 N 个用户轮次，更早的替换为一条摘要 system 消息。

## 注意事项

- 直接 `messages.slice(-20)` 极容易切在一半工具调用中间导致接口报错。
- 验证方式：消息角色约束与 API 规范核对。
