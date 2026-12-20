---
title: "Node.js：node --test，内置测试运行器零依赖"
slug: node-test
summary: "node --test 跑内置 test runner，describe/it 风格 API 自带，不用再装 Jest。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-12-13
publishedAt: 2026-12-13
tags: [node, 测试, 效率]
---

## 操作

```javascript
// math.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('加法', () => {
  assert.equal(1 + 1, 2);
});
```

```bash
node --test                # 跑当前目录全部测试
node --test math.test.js   # 跑指定文件
```

## 注意事项

- `node:assert/strict` 严格比较，类型不同直接失败。
- 输出带通过/失败汇总与耗时，适合挂进 CI。
- 已实测：本机运行示例测试全部通过。
