---
title: "Node.js：ESM 与 CommonJS 混用的坑"
slug: node-esm-cjs
summary: "import 与 require 并存时代，package.json 的 type 字段决定 .js 怎么解析。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-12-13
publishedAt: 2026-12-13
tags: [node, 模块, 排障]
draft: true
---

## 操作

```json
// package.json 里控制解析方式
{ "type": "module" }   // .js 按 ESM 解析（import/export）
{ "type": "commonjs" } // .js 按 CJS 解析（require/module.exports）
```

- 不确定就写全后缀：`.mjs` 永远 ESM，`.cjs` 永远 CJS；
- ESM 里要用 `require`：`import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`

## 注意事项

- 报 `require is not defined` 或 `ERR_REQUIRE_ESM` 时，先查 `type` 字段与文件后缀。
- 已实测：本机 .mjs / .cjs 各格式执行正常。
