---
title: 'LLM API：用 base_url 切换不同模型供应商'
slug: llm-api-base-url-switch
summary: '多数厂商兼容 OpenAI 风格的 /v1 路径，换 base_url 与模型名即可切换后端。'
category: llm-dev
tools: []
toolVersion: 'OpenAI 兼容 REST API'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['LLM', 'API', 'Node']
draft: true
---

## 操作

把供应商配置抽成环境变量，代码里只认一套 `/chat/completions` 格式：

```javascript
const BASE_URL = process.env.LLM_BASE_URL ?? 'https://api.openai.com/v1';
const API_KEY = process.env.LLM_API_KEY;

const res = await fetch(`${BASE_URL.replace(/\/$/, '')}/chat/completions`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model: process.env.LLM_MODEL ?? 'gpt-4o-mini',
    messages: [{ role: 'user', content: '你好' }],
  }),
});
```

## 注意事项

- 各厂商对 `tools`、`response_format` 的兼容程度不同，换后端后先跑一遍工具调用测试。
- 已实测：本机用本地模拟 `/v1/chat/completions` 端点验证上述 fetch 请求格式正常。
