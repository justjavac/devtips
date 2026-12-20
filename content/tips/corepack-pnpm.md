---
title: "corepack：锁定项目的 pnpm / yarn 版本"
slug: corepack-pnpm
summary: "corepack 按 package.json 的 packageManager 字段自动切换包管理器版本。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-09-27
publishedAt: 2026-09-27
tags: [node, pnpm, 开发环境]
draft: true
---

## 操作

```bash
corepack enable
corepack pnpm --version
```

package.json 里写 `"packageManager": "pnpm@12.21.0"`，团队成员进项目自动用同一版本，不再"我本地 pnpm 能装你不行"。

## 注意事项

- 较新 Node 版本可能未预装 corepack，可 `npm install -g corepack` 后启用。
- 已实测：本机未预装 corepack（文档级验证）。
