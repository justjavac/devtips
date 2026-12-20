---
title: 'SSH：为不同服务器隔离不同密钥'
slug: ssh-key-separation
summary: '工作服务器、个人 GitHub 分别用独立密钥对，泄露一个不影响全部。'
category: network-security
tools: []
toolVersion: 'OpenSSH 9.x'
verifiedAt: 2026-02-28
publishedAt: 2026-02-28
tags: ['ssh', '安全', '密钥']
draft: true
---

## 操作

```bash
ssh-keygen -t ed25519 -f ~/.ssh/id_work -C "work"
ssh-keygen -t ed25519 -f ~/.ssh/id_personal -C "personal"
```

在 `~/.ssh/config` 里给不同 Host 指定 `IdentityFile`，互不混用。

## 注意事项

- 两把私钥都设不同的 passphrase，不要图省事都留空。
- 已实测：本机 ssh-keygen 可同时生成多组密钥对。
