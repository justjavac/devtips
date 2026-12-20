---
title: "Node.js：退出码与 process.exitCode"
slug: node-process-exit
summary: "脚本失败用 process.exitCode = 1，CI 才能正确判红。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-09-18
publishedAt: 2026-09-18
tags: [node, 脚本, 排障]
---

## 操作

```javascript
if (!ok) {
  console.error('检查未通过');
  process.exitCode = 1;   // 等事件循环排空后退出，比 process.exit(1) 更温和
}
```

## 注意事项

- `process.exit(1)` 会强杀，可能截断未写完的 stdout/stderr，优先用 exitCode。
- 已实测：本机退出码与 CI 判断一致。
