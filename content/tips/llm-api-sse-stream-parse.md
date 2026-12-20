---
title: 'LLM API：解析流式 SSE 输出（Node ReadableStream）'
slug: llm-api-sse-stream-parse
summary: '开启 stream: true 后按行缓冲解析 data: 事件，网络分片半个包也能处理。'
category: llm-dev
tools: ['nodejs']
toolVersion: 'Node.js 26'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['LLM', 'SSE', '流式输出']
draft: true
---

## 操作

SSE 会被网络任意切包，必须**按行缓冲**直到遇到换行再处理：

```javascript
const decoder = new TextDecoder();
let buffer = '';
const reader = res.body.getReader();
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });
  const lines = buffer.split('\n');
  buffer = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') { console.log('\n[done]'); return; }
    const delta = JSON.parse(payload)?.choices?.[0]?.delta?.content;
    if (delta) process.stdout.write(delta);
  }
}
```

## 注意事项

- 直接对每包 `JSON.parse` 是最常见的坑——JSON 会被从中间切断。
- 已实测：本机对本地模拟分片 SSE 服务测试上述解析逻辑完整拼接出内容。
