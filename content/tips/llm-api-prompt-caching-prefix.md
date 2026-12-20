---
title: '提示词缓存（Prompt Caching）：把不变的前缀放最前面'
slug: llm-api-prompt-caching-prefix
summary: '稳定的长 system prompt 和工具定义放在消息最前面，命中前缀缓存大幅省钱提速。'
category: llm-dev
tools: []
toolVersion: 'OpenAI / Anthropic API'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['LLM', '成本', '缓存']
draft: true
---

## 操作

消息排列按"从稳定到易变"：

1. 固定 `tools` 定义（字段顺序也尽量固定）；
2. 固定长 `system` 说明与示例文档；
3. 对话历史（只追加、不重写前面的内容）；
4. 最后放**每次变化的内容**（当前时间戳、用户最新输入）。

## 注意事项

- 常见反模式：把 `当前时间：xxx` 插在 system prompt 第一行——每秒都在变，前缀缓存直接失效。
- 验证方式：缓存前缀机制与 API 文档核对。
