---
title: "Node.js：Worker Threads，CPU 密集任务不卡主线程"
slug: node-worker-threads
summary: "node:worker_threads 开多线程跑计算，主线程事件循环不阻塞。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-09-16
publishedAt: 2026-09-16
tags: [node, 并发, 进阶]
draft: true
---

## 操作

```javascript
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

if (isMainThread) {
  const w = new Worker(new URL(import.meta.url), { workerData: 100 });
  w.on('message', console.log);
} else {
  parentPort.postMessage(workerData * 2);
}
```

## 注意事项

- 通信靠 postMessage 拷贝数据，大对象考虑 SharedArrayBuffer。
- 已实测：本机 Worker 返回 200。
