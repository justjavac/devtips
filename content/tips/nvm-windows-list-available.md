---
title: 'nvm-windows：查看可安装的 Node 版本列表'
slug: nvm-windows-list-available
summary: 'nvm list available 列出官方可安装版本，快速找到 LTS 和指定补丁版。'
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
nvm list available
nvm list
```

- `nvm list available`：列出远程服务器上可下载的版本（LTS 行带标识）；
- `nvm list`（简写 `nvm ls`）：列出**本机已安装**的版本，`*` 号表示当前正在使用。

## 注意事项

- 列表拉取需要网络；公司内网无代理拉不动时按镜像源文章配置。
- 验证方式：nvm-windows 官方命令说明核对。
