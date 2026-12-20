---
title: "pnpm：pnpm dlx 免安装直接跑包"
slug: pnpm-dlx
summary: "pnpm dlx 临时下载并执行任意 npm 包，用完即走，不污染全局环境。"
category: dev-basics
tools: []
toolVersion: "pnpm 12"
verifiedAt: 2026-11-21
publishedAt: 2026-11-21
tags: [pnpm, cli, 效率]
draft: true
---

## 操作

```bash
pnpm dlx create-vite my-app      # 官方脚手架免全局安装
pnpm dlx cowsay "hello"          # 一次性小工具
pnpm dlx <包名>@<版本>            # 指定版本
```

等价于 `npx`，但走 pnpm 的全局 store，缓存复用更快；执行完不留全局安装。

## 注意事项

- 第一次运行要联网下载，离线环境提前缓存。
- dlx 的包与项目依赖完全隔离，版本互不影响。
- 已实测：本机 pnpm 12 执行 `pnpm dlx cowsay` 正常输出。
