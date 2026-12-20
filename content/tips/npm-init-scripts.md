---
title: "npm：npm init 与 package.json scripts"
slug: npm-init-scripts
summary: "npm init 生成 package.json，scripts 里写常用命令，npm run 一键启动。"
category: dev-basics
tools: []
toolVersion: "npm 11"
verifiedAt: 2026-10-22
publishedAt: 2026-10-22
tags: [npm, 入门, 项目配置]
draft: true
---

## 操作

```json
{
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "test": "node --test"
  }
}
```

`npm run dev`、`npm run build`、`npm test`（test 可省略 run）。

## 注意事项

- scripts 里的命令优先用项目本地 `node_modules/.bin`，不用全局安装。
- 已实测：本仓库 scripts 正常执行。
