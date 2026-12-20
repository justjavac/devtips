---
title: 'Function Calling 完整循环：tool_calls 怎么接回模型'
slug: llm-api-function-calling-loop
summary: '模型只负责"决定调哪个函数"，执行与把结果塞回对话循环是你的代码做的。'
category: llm-dev
tools: ['nodejs']
toolVersion: 'OpenAI 兼容 Tools API'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['LLM', 'function-calling', 'Node']
draft: true
---

## 操作

最小循环骨架：

```javascript
const messages = [{ role: 'user', content: '北京今天多少度？' }];
while (true) {
  const res = await callModel(messages, tools); // 你的请求封装
  const msg = res.choices[0].message;
  messages.push(msg);
  if (!msg.tool_calls?.length) { console.log(msg.content); break; }
  for (const call of msg.tool_calls) {
    const args = JSON.parse(call.function.arguments);
    const result = await executeLocalTool(call.function.name, args);
    messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
  }
}
```

## 注意事项

- 回传 tool 消息时必须带原样的 `tool_call_id`，漏了会报 400。
- 必须设置最大循环次数上限（如 8 次）防止模型无限调工具。
- 已实测：本机配合本地模拟模型服务跑通 1 轮 tool_calls 后返回最终回答。
