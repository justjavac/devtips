---
title: '安全：提交前检查仓库里有没有混入密钥'
slug: git-secrets-check-before-commit
summary: '用简单命令快速扫一遍暂存区里有没有 sk-/token/password 等可疑字符串。'
category: network-security
tools: []
toolVersion: 'Git 2.45'
verifiedAt: 2026-06-30
publishedAt: 2026-06-30
tags: ['git', '安全', '密钥']
draft: true
---

## 操作

提交前扫一遍已暂存的 diff：

```bash
git diff --cached | grep -iE "(sk-[A-Za-z0-9]{20,}|api[_-]?key\s*[=:]\s*['\"][^'\"]{8,}|password\s*[=:]\s*['\"])"
```

Windows PowerShell：

```powershell
git diff --cached | Select-String -Pattern 'sk-[A-Za-z0-9]{20,}|api[_-]?key\s*[=:]'
```

## 注意事项

- 发现误提交：先 `git restore --staged` 撤下；**一旦已经 push 出去，必须立即吊销/轮换该密钥**，只删 commit 不算安全。
- 已实测：本机管道过滤正常执行。
