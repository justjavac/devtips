---
title: "nvm-windows：一台电脑切换多个 Node 版本"
slug: nvm-windows
summary: "nvm install / use 切换 Node 版本，老项目跑 18、新项目跑 22 互不打架。"
category: dev-basics
tools: ["nvm-windows","nodejs"]
toolVersion: "nvm-windows 1.x"
verifiedAt: 2026-09-27
publishedAt: 2026-09-27
tags: [node, 开发环境, 版本管理]
draft: true
---

## 操作

```bat
nvm install 22
nvm install 18.20.0
nvm use 22
nvm list
```

## 注意事项

- 与 fnm / volta 相比，nvm-windows 需要管理员权限切换软链接。
- 已实测：本机文档级验证。
