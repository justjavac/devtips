---
title: 'LLM 成本优化：记录每次调用的 token 用量'
slug: llm-api-token-cost-estimate
summary: 'API 返回 usage 里含 prompt_tokens / completion_tokens，用脚本按单价算账。'
category: llm-dev
tools: ['nodejs']
toolVersion: 'OpenAI 兼容 API'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['LLM', '成本', 'token']
draft: true
---

## 操作

把 usage 包装进你的请求封装里累计统计：

```javascript
let totalPrompt = 0, totalCompletion = 0;
// 单价单位：元 / 每百万 token（按你供应商当前价格修改）
const inputPrice = 2.5, outputPrice = 10;
function recordUsage(json) {
  totalPrompt += json?.usage?.prompt_tokens ?? 0;
  totalCompletion += json?.usage?.completion_tokens ?? 0;
  return ((totalPrompt * inputPrice + totalCompletion * outputPrice) / 1e6);
}
```

省钱三板斧：缩短 system prompt、历史对话超限时裁剪/摘要、轻量任务用小模型。

## 注意事项

- `max_tokens` 限制的是最大输出长度，长提示本身照样计 prompt token。
- 流式响应默认不返回 usage（部分 API 需 `stream_options: { include_usage: true }`）。
- 已实测：本机 Node 对模拟 usage 字段累加统计正常。
