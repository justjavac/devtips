---
title: '提示词：要求严格 JSON 输出并自动校验'
slug: prompt-output-json-schema
summary: '让模型只输出 JSON 并给完整样例，代码侧直接 JSON.parse 解析零清洗。'
category: llm-dev
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-03-23
publishedAt: 2026-03-23
tags: ['prompt', 'JSON', '开发']
draft: true
---

## 操作

提示词末尾写：

```text
只输出合法 JSON（不要 Markdown 代码块、不要解释文字），结构严格如下：
{"summary":"一句话摘要","tags":["标签1","标签2"],"score":1}
所有字段必填，score 为 1 到 10 的整数。
```

## 注意事项

- 解析失败时把报错与原始输出一起丢回模型让它"修正为合法 JSON"。
- 生产环境正式调用优先使用 API 的结构化输出（JSON Schema / response_format）参数，比纯靠提示词更稳。
