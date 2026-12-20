---
title: "Node.js：spawn 调用外部命令"
slug: node-child-process
summary: "spawn 起子进程跑 git/脚本，实时读 stdout/stderr，execSync 拿同步结果。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-09-17
publishedAt: 2026-09-17
tags: [node, 进阶, 自动化]
draft: true
---

## 操作

```javascript
import { spawn, execSync } from 'node:child_process';

// 流式输出
const p = spawn('git', ['status', '--short']);
p.stdout.on('data', d => process.stdout.write(d));
p.on('exit', code => console.log('exit', code));

// 同步拿结果
console.log(execSync('git rev-parse HEAD').toString().trim());
```

## 注意事项

- 传数组参数避免 shell 注入；必须走 shell 时加 `shell: true`。
- 已实测：本机 spawn/exit 输出正常。
