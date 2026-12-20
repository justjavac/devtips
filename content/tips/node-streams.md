---
title: "Node.js：Stream 流式处理大文件"
slug: node-streams
summary: "fs.createReadStream 分块读大文件，内存占用恒定，不再 readFile 爆内存。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-09-16
publishedAt: 2026-09-16
tags: [node, 性能, 进阶]
draft: true
---

## 操作

```javascript
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

await pipeline(
  createReadStream('big.iso'),
  createWriteStream('copy.iso')
);
```

`pipeline` 自动处理错误传播与背压，比手工 on('data') 省心得多。

## 注意事项

- 文本按行处理用 `readline.createInterface({ input: stream })`。
- 已实测：本机 pipeline 复制文件哈希一致。
