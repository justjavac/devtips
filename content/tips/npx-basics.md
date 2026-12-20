---
title: "npx：执行本地 bin 与临时包"
slug: npx-basics
summary: "npx 优先用项目本地 node_modules/.bin 的包，没装才临时下载。"
category: dev-basics
tools: []
toolVersion: "npm 11"
verifiedAt: 2026-09-20
publishedAt: 2026-09-20
tags: [npm, 效率, 入门]
draft: true
---

## 操作

```bash
npx vite                 # 优先用项目本地的 vite
npx --no-install eslint  # 不下载，只跑已安装
```

## 注意事项

- 在 scripts 里写命令不用加 npx（scripts 已把 .bin 加进 PATH）。
- 已实测：本机 npx 本地命令执行正常。
