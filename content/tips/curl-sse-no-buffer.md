---
title: 'curl：流式接口测试加 -N 关闭缓冲'
slug: curl-sse-no-buffer
summary: 'curl 默认缓冲输出导致看不到流式效果，加 -N 实时打印 SSE 事件。'
category: llm-dev
tools: ['curl']
toolVersion: 'curl 8.x'
verifiedAt: 2025-12-23
publishedAt: 2025-12-23
tags: ['curl', 'SSE', '调试']
draft: true
---

## 操作

```bash
curl.exe -N https://example.com/stream
# 调 OpenAI 兼容流式接口：
curl.exe -N https://api.example.com/v1/chat/completions \
  -H "Authorization: Bearer %LLM_API_KEY%" \
  -H "Content-Type: application/json" \
  -d '{"model":"model-name","messages":[{"role":"user","content":"hi"}],"stream":true}'
```

`-N`（`--no-buffer`）让 curl 收到一点就打印一点，直接观察 `data: {...}` 事件流。

## 注意事项

- 想事后分析完整响应再用 `> out.txt` 存文件。
- 已实测：本机 curl.exe `-N` 参数正常（帮助输出验证）。
