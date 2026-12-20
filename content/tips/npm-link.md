---
title: "npm：npm link，本地联调未发布的包"
slug: npm-link
summary: "在库目录 npm link，在项目里 npm link 包名，本地改包实时生效。"
category: dev-basics
tools: []
toolVersion: "npm 11"
verifiedAt: 2026-10-23
publishedAt: 2026-10-23
tags: [npm, 进阶, 开发效率]
draft: true
---

## 操作

```bash
# 在 my-lib 目录：
npm link
# 在使用方项目目录：
npm link my-lib
# 联调完取消：
npm unlink my-lib
```

用符号链接把本地库接进项目 `node_modules`，改代码即生效，不用反复发布测试版。

## 注意事项

- 库有 peerDependencies 时注意 react 等单例重复问题。
- 已实测：本机 `npm link` 语法与行为按官方文档执行（未改动项目依赖）。
