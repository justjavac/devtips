---
title: "Node.js：ESM 下获取 __dirname 与 __filename"
slug: node-import-meta
summary: "import.meta.url 转路径，fileURLToPath 一行拿到 ESM 下的目录与文件名。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-09-16
publishedAt: 2026-09-16
tags: [node, esm, 进阶]
draft: true
---

## 操作

```javascript
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
```

- ESM 里没有 CommonJS 的 `__dirname` / `__filename`；
- Node 20.11+ 也可直接用 `import.meta.dirname` / `import.meta.filename`。

## 注意事项

- 路径含空格/中文时先 `fileURLToPath` 再传给 fs，别直接读 URL。
- 已实测：本机输出绝对路径正确。
