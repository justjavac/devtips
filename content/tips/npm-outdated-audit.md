---
title: "npm：outdated 看过期依赖，audit 查已知漏洞"
slug: npm-outdated-audit
summary: "npm outdated 列过期依赖三列对比，npm audit 按依赖树查漏洞并分级。"
category: network-security
tools: []
toolVersion: "npm 11 / pnpm 12"
verifiedAt: 2026-11-21
publishedAt: 2026-11-21
tags: [npm, 依赖管理, 安全]
draft: true
---

## 操作

```bash
npm outdated          # Current / Wanted / Latest 三列对比
npm audit             # 按依赖树查漏洞并分级
npm audit fix         # 自动升级到安全版本（不破坏 semver 范围）
```

pnpm 用户对应：`pnpm outdated`、`pnpm audit`、`pnpm audit --fix`。

## 注意事项

- outdated 的"Latest"可能跨大版本，升级前先看 CHANGELOG。
- `audit fix` 搞不定的才考虑 `--force`（可能引入 breaking change，慎用）。
- 已实测：本仓库 `pnpm outdated` 与 `pnpm audit` 正常输出。
