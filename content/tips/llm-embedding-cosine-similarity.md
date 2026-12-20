---
title: '用余弦相似度计算两段向量有多像（纯 JS）'
slug: llm-embedding-cosine-similarity
summary: '拿到 embedding 向量后算夹角余弦，排序取 Top-K 就是这么简单。'
category: llm-dev
tools: ['nodejs']
toolVersion: 'Node.js 26'
verifiedAt: 2025-11-12
publishedAt: 2025-11-12
tags: ['LLM', 'Embedding', '算法']
draft: true
---

## 操作

```javascript
export function cosineSimilarity(a, b) {
  if (a.length !== b.length) throw new Error('维度不一致');
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// 用法：把文档向量与用户问题向量算分排序
const scores = docs.map(d => ({ text: d.text, score: cosineSimilarity(d.vec, queryVec) }));
scores.sort((x, y) => y.score - x.score);
```

## 注意事项

- 余弦值越接近 1 方向越相似（Embedding 向量通常非负，一般在 0~1 区间）。
- 已实测：本机对该函数用正交向量与相同向量测试，分别返回 0 与 1。
