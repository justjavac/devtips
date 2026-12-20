---
title: "Git：credential.helper，凭据存哪最安全"
slug: git-credential-helper
summary: "manager / store 存储 HTTPS 凭据，免每次输密码；store 是明文慎用。"
category: network-security
tools: []
toolVersion: "Git 2.45"
verifiedAt: 2026-09-15
publishedAt: 2026-09-15
tags: [git, 安全, 配置]
draft: true
---

## 操作

```bash
git config --global credential.helper manager   # 系统凭据管理器（Windows 推荐）
git config --global credential.helper store     # 明文存 ~/.git-credentials（不推荐）
git config --list | findstr credential
```

## 注意事项

- 别用 `store` 存生产账户密码；优先用 SSH key 或管理器。
- 已实测：本机凭据配置查询正常。
