---
title: "Node.js：--trace-warnings 定位弃用警告"
slug: node-flags
summary: "依赖库报 DeprecationWarning 时加 --trace-warnings 打印完整调用栈。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-09-20
publishedAt: 2026-09-20
tags: [node, 排障, 进阶]
draft: true
---

## 操作

```bash
node --trace-warnings app.js
NODE_OPTIONS="--trace-warnings" npm run dev
```

## 注意事项

- 定位到具体文件行号后，看是哪个依赖还在用旧 API，升级或提 issue。
- 已实测：本机触发弃用警告时打印完整调用栈。
