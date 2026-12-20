---
title: WSL：一条命令装 Linux 子系统
slug: wsl-install
summary: wsl --install 开启 WSL2 并装默认发行版，Windows 上直接跑 Linux 命令。
category: terminal-shell
tools:
  - wsl
toolVersion: WSL 2.x
verifiedAt: 2026-09-28
publishedAt: 2026-09-28
tags:
  - wsl
  - 开发环境
  - 效率
draft: true
---

## 操作

```bat
wsl --install
wsl --list --verbose
wsl --update
```

## 注意事项

- 需要管理员权限与虚拟化开启；家庭版同样可用。
- 文件互访：Windows 访问 Linux 用 `\\wsl$\`，Linux 访问 Windows 用 `/mnt/c/`。
- 已实测：本机 `wsl --status` 正常返回。
