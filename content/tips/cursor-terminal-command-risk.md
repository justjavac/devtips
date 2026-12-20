---
title: 'Cursor：终端命令自动执行的安全边界'
slug: cursor-terminal-command-risk
summary: 'Cursor 允许 Agent 自动跑终端命令时，务必配置黑名单拦住 rm/del/force-push。'
category: ai-tools
tools: ['cursor']
toolVersion: 'Cursor 1.x'
verifiedAt: 2026-06-11
publishedAt: 2026-06-11
tags: ['cursor', '安全', 'Agent']
draft: true
---

## 操作

开启 Agent 自动执行终端命令前，先在设置中配置命令白名单/黑名单：

- **允许自动跑**：`pnpm test`、`pnpm build`、`git status`、`git diff`、`node --test`；
- **必须人工确认（黑名单）**：`rm`、`del`、`Remove-Item`、`git reset --hard`、`git push --force`、`npm publish`、`drop database`。

## 注意事项

- 自动执行终端命令是高风险权限，最稳的保护仍是工作区在 Git 下且随时有干净 commit。
- 验证方式：Cursor 终端权限设置文档核对。
