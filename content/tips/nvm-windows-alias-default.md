---
title: 'nvm-windows：给常用 Node 版本起别名快速切换'
slug: nvm-windows-alias-default
summary: 'nvm alias 给版本号起名，nvm use lts 或工作版本一键切换环境。'
category: dev-basics
tools: ["nvm-windows","nodejs"]
toolVersion: 'nvm-windows 1.x'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['node', '版本管理', '效率']
draft: true
---

## 操作

```bat
nvm install lts
nvm alias work 22.11.0
nvm alias old 18.20.0
nvm use work
node -v
```

以后在不同项目间切换只需 `nvm use work` / `nvm use old`，不用记一长串版本号。

## 注意事项

- `nvm use` 会改写全局软链接，切换后重开终端确认 PATH 指向已更新。
- 验证方式：nvm-windows 官方命令说明核对。
