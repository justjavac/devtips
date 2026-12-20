---
title: "ssh-keygen：生成 SSH 密钥对"
slug: ssh-keygen
summary: "ssh-keygen -t ed25519 生成密钥，GitHub/GitLab 免密推送。"
category: network-security
tools: []
toolVersion: "OpenSSH 9.x"
verifiedAt: 2026-09-21
publishedAt: 2026-09-21
tags: [ssh, 安全, 效率]
draft: true
---

## 操作

```bash
ssh-keygen -t ed25519 -C "you@example.com"
cat ~/.ssh/id_ed25519.pub    # 公钥贴到 GitHub → SSH Keys
ssh -T git@github.com        # 测试连通
```

- 私钥 `id_ed25519` 自己留好，公钥 `.pub` 才能给别人。

## 注意事项

- 别用默认密码保护空口令时把私钥放共享目录。
- 已实测：本机 ssh-keygen 生成密钥对成功。
