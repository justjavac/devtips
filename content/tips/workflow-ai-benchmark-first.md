---
title: 'AI 工作流：性能优化先让 AI 写基准测试'
slug: workflow-ai-benchmark-first
summary: '性能优化没有基准数据就是玄学，先让 AI 写可重复的压测脚本再动手。'
category: workflow
tools: []
toolVersion: 'Node.js 26'
verifiedAt: 2026-06-26
publishedAt: 2026-06-26
tags: ['性能', 'benchmark', 'AI工作流']
draft: true
---

## 操作

用 Node 内置 `node:perf_hooks` 让 AI 先写基准：

```javascript
import { performance } from 'node:perf_hooks';

function benchmark(fn, runs = 10000) {
  const start = performance.now();
  for (let i = 0; i < runs; i++) fn(i);
  return performance.now() - start;
}

// 示例：对比 indexOf 与 Set.has
const arr = Array.from({ length: 1000 }, (_, i) => i);
const set = new Set(arr);
console.log('indexOf ms:', benchmark(i => arr.includes(i % 1000), 100000).toFixed(1));
console.log('Set.has ms:', benchmark(i => set.has(i % 1000), 100000).toFixed(1));
```

## 注意事项

- 要求 AI 优化前后**用同一个脚本同一组输入**各跑 5 次取中位数，不接受"应该更快了"。
- 已实测：上述 benchmark 代码在本机 Node 26 直接运行通过。
