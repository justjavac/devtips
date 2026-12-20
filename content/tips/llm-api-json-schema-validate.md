---
title: '结构化输出：拿到 JSON 后务必做字段校验'
slug: llm-api-json-schema-validate
summary: '就算模型支持 JSON mode，也不保证字段值合法，程序侧必须二次校验。'
category: llm-dev
tools: ['nodejs']
toolVersion: 'Node.js 26'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['LLM', 'JSON', 'Schema']
draft: true
---

## 操作

用轻量校验函数验证关键字段的类型与范围（无需为简单结构装库）：

```javascript
function validateItem(obj) {
  const errors = [];
  if (typeof obj?.title !== 'string' || obj.title.length === 0) errors.push('title 必须是非空字符串');
  if (typeof obj?.priority !== 'number' || ![1, 2, 3].includes(obj.priority)) errors.push('priority 必须是 1/2/3');
  return { ok: errors.length === 0, errors };
}
```

失败处理策略：把 `errors` 拼成一句话连同原始 JSON 发回模型要求重生成（最多重试 2 次）。

## 注意事项

- 生产项目字段复杂时推荐用 `zod` 或 `ajv` 做严格 schema 校验。
- 已实测：本机测试上述校验函数对合法与非法样本返回结果正确。
