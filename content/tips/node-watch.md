---
title: "Node.js：--watch 改文件自动重启，nodemon 可以退役了"
slug: node-watch
summary: "node --watch app.js 监听文件变化自动重启进程，Node 18+ 内置，零依赖。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-12-10
publishedAt: 2026-12-10
tags: [node, 开发效率]
draft: true
---

## 操作

```bash
node --watch app.js
node --watch-path ./src app.js    # 只监听指定目录
```

保存文件进程自动重启，开发小脚本不用再装 nodemon。

## 注意事项

- Node 18+ 可用，生产环境别用（用 pm2 / systemd 这类进程管理器）。
- 监听大目录有性能开销，用 `--watch-path` 收窄范围。
- 已实测：本机修改被监听文件后进程自动重启。
