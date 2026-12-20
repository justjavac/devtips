---
title: 'LLM 重试防重复：幂等键（Idempotency-Key）'
slug: llm-api-idempotency-key
summary: '网络超时重试可能让同一请求跑两次，加幂等键让服务端识别重复请求。'
category: llm-dev
tools: ['nodejs']
toolVersion: '支持 Idempotency-Key 的 API'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['LLM', 'API', '可靠性']
draft: true
---

## 操作

业务侧生成稳定键（同一次逻辑请求重试时用同一个值）：

```javascript
import crypto from 'node:crypto';

const requestId = crypto.randomUUID();
// 发起与重试时都带同一个 requestId：
// headers['Idempotency-Key'] = requestId
```

自建网关可在内存或 Redis 里缓存 `requestId → 响应结果`（设 5~10 分钟 TTL），重复到达时直接返回缓存结果。

## 注意事项

- 如果你这边是"客户端断连后重试"，注意区分新旧请求，别把用户改过的内容当成重复请求返回旧结果。
- 已实测：本机用本地模拟带 Map 缓存的服务验证重复键返回同一响应。
