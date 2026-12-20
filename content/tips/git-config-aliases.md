---
title: "Git：alias 别名，高频命令一键缩写"
slug: git-config-aliases
summary: "git config alias 自定义短命令，git co / git lg 少敲一串。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-09-15
publishedAt: 2026-09-15
tags: [git, 配置, 效率]
draft: true
---

## 操作

```bash
git config --global alias.co checkout
git config --global alias.br branch
git config --global alias.st status
git config --global alias.lg "log --oneline --graph --decorate"
git lg
```

## 注意事项

- 别名支持子命令组合，日常最顺手的是 lg 和 st。
- 已实测：本机临时别名设置与调用正常。
