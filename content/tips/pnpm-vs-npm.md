---
title: "pnpm 与 npm 怎么选，锁文件别混用"
slug: pnpm-vs-npm
summary: "团队统一一种包管理器，pnpm-lock.yaml 与 package-lock.json 别同时提交。"
category: dev-basics
tools: []
toolVersion: "pnpm 12 / npm 11"
verifiedAt: 2026-09-20
publishedAt: 2026-09-20
tags: [npm, pnpm, 依赖管理]
draft: true
---

## 操作

- **pnpm**：全局内容寻址存储，磁盘占用小，严格依赖隔离（幻影依赖报错）；
- **npm**：Node 自带，零安装，生态最广；
- 项目根目录放 `packageManager` 字段（配合 corepack）锁定版本：

```json
{ "packageManager": "pnpm@12.21.0" }
```

## 注意事项

- 混用包管理器会导致依赖树不一致，提交前删掉另一种 lock 文件。
- 已实测：本仓库固定使用 pnpm 12。
