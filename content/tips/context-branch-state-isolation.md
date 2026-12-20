---
title: '上下文：Git 分支切换后主动告知 AI 状态变了'
slug: context-branch-state-isolation
summary: '切了分支或 reset 后旧对话里 AI 还按旧代码理解，提醒它重新读文件。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-07-20
publishedAt: 2026-07-20
tags: ['prompt', '上下文', 'git']
draft: true
---

## 操作

如果同一个 AI 会话里你手动做了这些操作：

- `git checkout` / `git switch` 换了分支；
- `git pull` 拉了别人新代码；
- 回退了它的某次修改；

在让它继续干活之前，先发一句：

> 注意：我刚在外部把分支切到了 `release/1.2`（或回退了刚才的文件改动），之前对话里关于文件内容的记忆已过期。请先用 `git status` 和重新读取相关文件确认当前真实代码，再继续。

## 注意事项

- "AI 凭记忆里的旧代码片段改新文件"是切分支后常见的冲突与 Bug 根源。
