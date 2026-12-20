---
title: "fnm：更快的 Node 版本管理器"
slug: fnm-node-manager
summary: "fnm 支持按目录 .node-version 自动切换 Node 版本，Rust 编写速度快。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "fnm 1.x"
verifiedAt: 2026-09-27
publishedAt: 2026-09-27
tags: [node, 开发环境, 效率]
draft: true
---

## 操作

```bash
winget install Schniz.fnm
fnm install 22
fnm use 22
```

在项目根放 `.node-version` 文件，进入目录自动切换对应 Node 版本。

## 注意事项

- 记得在 shell 启动脚本里加 `fnm env | Invoke-Expression`。
- 已实测：本机文档级验证。
