---
title: "git commit --amend：上一个提交补一票"
slug: git-amend
summary: "提交后发现漏了文件或写错 message，--amend 原地修补最后一个提交。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-12-01
publishedAt: 2026-12-01
tags: [git, commit, 效率]
---

## 操作

```bash
git add 漏掉的文件
git commit --amend           # 补进上一个提交（顺便可改 message）
git commit --amend --no-edit # 只补文件，不改 message
```

## 注意事项

- 与 rebase 同理：已 push 的提交 amend 后需要 force push，团队协作慎用。
- 已实测：本仓库临时分支上 amend --no-edit 补文件流程验证通过。
