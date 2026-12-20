---
title: "pnpm：add -D / -P / -g，装对位置"
slug: pnpm-add-flags
summary: "-D 装开发依赖、-P 装生产依赖、-g 装全局工具，三种位置别混。"
category: dev-basics
tools: []
toolVersion: "pnpm 12"
verifiedAt: 2026-12-11
publishedAt: 2026-12-11
tags: [pnpm, 依赖管理, 入门]
draft: true
---

## 操作

```bash
pnpm add lodash                  # 生产依赖（dependencies）
pnpm add -D vite typescript      # 开发依赖（devDependencies）
pnpm add -g @anthropic-ai/claude-code   # 全局 CLI 工具
pnpm remove 包名                  # 卸载
```

## 注意事项

- 构建工具（vite、tsup、测试框架）归 `-D`，线上运行要用的库归 `-P`。
- `-g` 装进全局 bin，装完直接敲命令。
- 已实测：本机在临时项目执行 add -D / remove 往返正常。
