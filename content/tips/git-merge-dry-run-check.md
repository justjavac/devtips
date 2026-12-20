---
title: 'Git：设置分支保护前先在本地模拟一次合并检查'
slug: git-merge-dry-run-check
summary: '合并大分支前先 fetch 最新远程代码本地试合，避免把半成品推上去。'
category: git-github
tools: ['git']
toolVersion: 'Git 2.45'
verifiedAt: 2025-10-27
publishedAt: 2025-10-27
tags: ['git', '分支', '协作']
draft: true
---

## 操作

```bash
git fetch origin
git switch main
git merge --no-commit --no-ff origin/feature-x
git merge --abort
```

`--no-commit --no-ff` 会把合并结果放进暂存区但不提交，看 diff 确认无误后再正常合并，有意外直接 `--abort` 干净撤回。

## 注意事项

- 只能在当前没有未提交改动（干净工作区）时使用。
- 已实测：本机 `merge --no-commit` 与 `--abort` 流程验证正常。
