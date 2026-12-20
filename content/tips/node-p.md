---
title: "Node.js：node -p 一行打印表达式"
slug: node-p
summary: "node -p 直接求值打印表达式，算数、看路径、读字段都不用写临时脚本。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-12-10
publishedAt: 2026-12-10
tags: [node, 效率]
draft: true
---

## 操作

```bash
node -p "1 + 2 * 3"                          # 7
node -p "process.version"                    # v26.13.1
node -p "require('node:os').cpus().length"   # CPU 核数
node -p "require('./package.json').name"
```

## 注意事项

- 需要模块时用 `require('node:os')` 这种带 node: 前缀的内置写法。
- 已实测：本机各表达式输出正确。
