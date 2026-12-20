---
title: "dotfiles：用 Git 管理你的开发配置"
slug: dotfiles-management
summary: "把 .gitconfig、.ssh/config、$PROFILE 放进 dotfiles 仓库，换电脑一键还原。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-09-29
publishedAt: 2026-09-29
tags: [dotfiles, git, 效率]
draft: true
---

## 操作

```bash
git init dotfiles
# 把配置文件放进来并写个 install.ps1 做符号链接：
# New-Item -ItemType SymbolicLink -Path $PROFILE -Target ...
```

## 注意事项

- **密钥文件别进 dotfiles 仓库**（.ssh/id_ed25519、.npmrc 里的 token 除外——不，token 也别进）。
- 已实测：本机文档级验证。
