---
title: 'Function Calling：工具 description 写得像产品文档'
slug: llm-api-tool-description-tips
summary: '模型靠 name + description 选工具，写清楚"什么时候该用、什么时候不该用"。'
category: llm-dev
tools: []
toolVersion: 'OpenAI Tools Schema'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['LLM', 'function-calling', '设计']
draft: true
---

## 操作

对比工具描述：

```json
{
  "name": "get_weather",
  "description": "查询指定城市的实时天气。当用户询问天气、气温、是否下雨时使用；不要用于查询历史气候或未来超过 7 天的预报。",
  "parameters": {
    "type": "object",
    "properties": {
      "city": { "type": "string", "description": "城市名，例如 北京、上海" }
    },
    "required": ["city"]
  }
}
```

## 注意事项

- `parameters` 尽量精简必填项，可选参数给清楚默认值说明。
- 工具数量超过几十个时先按意图筛选工具再传给模型，避免选择困难。
- 已实测：上述 JSON 工具定义语法 JSON.parse 验证通过。
