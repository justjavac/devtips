---
title: 'WSL：跨系统访问文件为什么慢，怎么避坑'
slug: wsl-file-access-speed-tips
summary: 'WSL2 里读写 /mnt/c/ 下的项目比读写 Linux 原生目录慢得多。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'WSL 2.x'
verifiedAt: 2025-11-26
publishedAt: 2025-11-26
tags: ['wsl', '性能', '开发环境']
---

## 操作

- 项目放在 Linux 原生目录里开发最快，例如 `~/code/project`（对应 Windows 访问路径 `\\wsl$\Ubuntu\home\你\code\project`）；
- 避免在 WSL 内对 `/mnt/c/...` 下的大型项目跑 `git status`、`npm install` 或大量小文件编译——跨文件系统调用开销大。

## 注意事项

- 代码在 Linux 文件系统时，git 与编译工具链也建议在 WSL 里运行，体验最一致。
- 已实测：本机装有 WSL2（Ubuntu），跨文件系统性能特征为官方文档通用结论。
