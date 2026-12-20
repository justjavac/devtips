---
title: "Node.js：EventEmitter 事件驱动"
slug: node-events
summary: "on 监听、emit 触发，解耦模块间通信，Node 里最常见的模式。"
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
import { EventEmitter } from 'node:events';

const bus = new EventEmitter();
bus.on('done', (n) => console.log('收到', n));
bus.emit('done', 42);
```

## 注意事项

- 只关心一次的事件用 `once`；监听器别超默认上限 10 个（会告警）。
- 已实测：本机触发收到 42。
