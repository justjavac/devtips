---
title: 'LLM API：超时控制与指数退避重试'
slug: llm-api-retry-backoff-timeout
summary: '429/5xx 才值得重试，400 直接报错；退避加随机抖动避免惊群。'
category: llm-dev
tools: ['nodejs']
toolVersion: 'Node.js 26'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['LLM', 'API', '可靠性']
draft: true
---

## 操作

只重试可恢复错误（429 限流、500/502/503/504 网关错误），加超时与随机抖动：

```javascript
async function fetchWithRetry(url, options, maxTries = 4) {
  for (let attempt = 0; attempt < maxTries; attempt++) {
    const res = await fetch(url, { ...options, signal: AbortSignal.timeout(15000) })
      .catch(err => ({ err }));
    if (res instanceof Response && res.status < 400) return res;
    const status = res.status ?? 0;
    const retryable = status === 0 || status === 429 || status >= 500;
    if (!retryable || attempt === maxTries - 1) throw res.err ?? new Error(`HTTP ${status}`);
    const delay = 500 * 2 ** attempt + Math.random() * 200;
    await new Promise(r => setTimeout(r, delay));
  }
}
```

## 注意事项

- 非流式请求超时要给足（LLM 生成常需 30~120 秒，15 秒只适合短请求）。
- 已实测：本机对模拟 503 → 503 → 200 的服务测试上述重试逻辑第 3 次成功。
