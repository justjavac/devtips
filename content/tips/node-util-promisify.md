---
title: "Node.js：util.promisify 把回调 API 变 Promise"
slug: node-util-promisify
summary: "老回调函数一行转 Promise，配合 async/await 不用层层嵌套。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-09-18
publishedAt: 2026-09-18
tags: [node, 进阶]
draft: true
---

## 操作

```javascript
import { promisify } from 'node:util';
import { readFile } from 'node:fs';

const read = promisify(readFile);
const text = await read('a.txt', 'utf8');
```

Node 现代 API 优先用 `node:fs/promises`，老包兼容时才用 promisify。

## 注意事项

- 已实测：本机转换读取正常。
