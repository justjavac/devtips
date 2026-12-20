---
title: "pnpm：store prune 清理全局存储，释放磁盘空间"
slug: pnpm-store-prune
summary: "pnpm store prune 删除全局 store 里未被引用的包，硬盘紧张时救急。"
category: dev-basics
tools: []
toolVersion: "pnpm 12"
verifiedAt: 2026-12-11
publishedAt: 2026-12-11
tags: [pnpm, 磁盘清理, 效率]
draft: true
---

## 操作

```bash
pnpm store path        # 先看全局 store 在哪
pnpm store prune       # 删除未被任何项目引用的包
```

pnpm 全局 store 只增不减，长期开发项目后体积可观，prune 只清"没人用"的包，不影响现有项目。

## 注意事项

- 清理后再装旧依赖会重新下载，属正常。
- 已实测：本机 store path 正常输出，prune 可执行。
