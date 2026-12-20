---
title: '为什么对话越长越贵？无状态 API 的工作原理'
slug: llm-token-context-why-cost
summary: '模型本身不记得你上一轮说过什么，每次请求都会重发全部历史。'
category: llm-dev
tools: []
toolVersion: '通用 LLM API'
verifiedAt: 2025-12-17
publishedAt: 2025-12-17
tags: ['LLM', 'token', '成本']
draft: true
---

## 操作

调用 `/chat/completions` 本质是无状态 HTTP 请求：你传进去的 `messages` 数组有多长，服务端就要处理多长的输入。

这意味着第 20 轮对话时，前 19 轮的每一句话都在**重复消耗 prompt token**——

- 省 token 的根本办法就是定期总结压缩旧历史、清空无关对话；
- 善用带状态响应 ID 或供应商 prompt caching 的产品能力。

## 注意事项

- 客户端 App 显示的"上下文占用 XX%"就是当前累计 token 占窗口的比例。
