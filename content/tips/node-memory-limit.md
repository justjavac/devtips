---
title: 'Node 排查内存泄露：--max-old-space-size 临时调大'
slug: node-memory-limit
summary: '构建大仓库提示 JavaScript heap out of memory 时先这样应急再查根因。'
category: dev-basics
tools: ["nodejs"]
toolVersion: 'Node.js 26'
verifiedAt: 2026-04-30
publishedAt: 2026-04-30
tags: ['node', '内存', '排障']
draft: true
---

## 操作

Windows PowerShell 临时给构建加内存上限：

```powershell
$env:NODE_OPTIONS="--max-old-space-size=8192"
pnpm build
```

跨平台写在脚本里可用 `node --max-old-space-size=8192 node_modules/.bin/...`。

## 注意事项

- 调大堆上限只是让它跑完，真正原因是依赖图膨胀或内存泄漏时要分析 `--heapsnapshot-near-heap-limit` 生成的快照。
- 已实测：本机该参数可正常传递给 Node 进程。
