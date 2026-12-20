---
title: '排查模型名写错：先查 /v1/models 列表'
slug: llm-api-models-endpoint-check
summary: '报 model_not_found 时先拉可用模型列表确认名字，别凭记忆硬写。'
category: llm-dev
tools: ['curl']
toolVersion: 'OpenAI 兼容 API'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['LLM', 'API', '排障']
draft: true
---

## 操作

```bash
curl.exe -s https://api.example.com/v1/models -H "Authorization: Bearer %LLM_API_KEY%" | jq -r '.data[].id'
```

把列出的模型 ID 原样复制到你的 `model` 字段里。

## 注意事项

- 部分第三方网关模型名带前缀（如 `provider/model`），必须按列表里的完整字符串填。
- 注意别把真实 Key 打进 shell 历史共享出去。
- 已实测：本机 curl.exe 命令语法正常。
