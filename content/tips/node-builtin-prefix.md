---
title: "Node.js：node: 前缀导入内置模块"
slug: node-builtin-prefix
summary: "import fs from 'node:fs' 明确区分内置模块与同名 npm 包，写法更稳。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-10-24
publishedAt: 2026-10-24
tags: [node, 入门]
---

## 操作

```javascript
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
```

## 注意事项

- `node:` 前缀保证优先命中内置模块，避免依赖目录里有同名包时产生歧义。
- 老版本 Node（<16）部分支持，主流 LTS 均可用。
- 已实测：本机带前缀导入正常。
