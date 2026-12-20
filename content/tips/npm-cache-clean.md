---
title: "npm：缓存位置与 cache verify"
slug: npm-cache-clean
summary: "npm cache verify 校验并清理损坏缓存，安装莫名报错时先试它。"
category: dev-basics
tools: []
toolVersion: "npm 11"
verifiedAt: 2026-10-23
publishedAt: 2026-10-23
tags: [npm, 缓存, 排障]
draft: true
---

## 操作

```bash
npm config get cache          # 看缓存目录
npm cache verify              # 校验完整性并回收垃圾
npm cache clean --force       # 强制清空（极少需要）
```

## 注意事项

- 优先 `verify`，别动不动 `clean --force`（重装会慢很多）。
- 已实测：本机 `npm config get cache` 正常返回路径。
