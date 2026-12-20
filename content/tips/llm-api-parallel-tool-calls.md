---
title: 'Function Calling：并行处理多个 tool_calls'
slug: llm-api-parallel-tool-calls
summary: '模型一次要求查三个城市天气时，用 Promise.all 并发执行工具再按 id 回传。'
category: llm-dev
tools: ['nodejs']
toolVersion: 'OpenAI Tools API'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['LLM', 'function-calling', '并发']
draft: true
---

## 操作

把串行 for 循环改为并发执行（只读无副作用工具适用）：

```javascript
const toolMessages = await Promise.all(msg.tool_calls.map(async (call) => {
  const args = JSON.parse(call.function.arguments);
  const result = await executeLocalTool(call.function.name, args);
  return { role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) };
}));
messages.push(...toolMessages);
```

## 注意事项

- **有副作用的工具（写库、发消息、下单）不要无脑并行**——同单同操作可能造成重复执行。
- `tool_call_id` 是匹配对应关系的键，并行返回顺序乱一点没关系，ID 对上就行。
