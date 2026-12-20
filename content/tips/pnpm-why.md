---
title: "pnpm：pnpm why，查某个依赖是谁引进来的"
slug: pnpm-why
summary: "pnpm why 包名 列出依赖链，想卸载的包不直接用？先看它是谁拉来的。"
category: dev-basics
tools: []
toolVersion: "pnpm 12"
verifiedAt: 2026-12-11
publishedAt: 2026-12-11
tags: [pnpm, 依赖管理, 排障]
draft: true
---

## 操作

```bash
pnpm why lodash
pnpm why react --recursive    # 递归展示完整依赖链
```

列出的路径清楚写着"谁 → 谁 → lodash"，想知道能不能安全卸载，先看它是直接依赖还是传递依赖。

## 注意事项

- 间接依赖不能简单删（被上层需要），要升/删找顶层包。
- 已实测：本仓库执行 `pnpm why` 正常输出依赖链。
