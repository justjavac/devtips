---
title: "npm：npm explain 排查重复安装"
slug: npm-explain
summary: "npm explain 包名 展示依赖引入路径，和 pnpm why 对应。"
category: dev-basics
tools: []
toolVersion: "npm 11"
verifiedAt: 2026-09-19
publishedAt: 2026-09-19
tags: [npm, 依赖管理, 排障]
draft: true
---

## 操作

```bash
npm explain 包名
npm ls 包名 --all         # 列出依赖树
```

排查"同一个包装了两份"或版本冲突时先看 explain 的路径。

## 注意事项

- 未安装的包 explain 会提示 not found。
- 已实测：本机 npm explain 正常输出依赖路径。
