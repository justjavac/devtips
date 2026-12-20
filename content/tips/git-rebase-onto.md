---
title: "Git：git rebase --onto，把分支搬到新基底"
slug: git-rebase-onto
summary: "rebase --onto 新基底 旧基底 分支，把一串提交整体搬到另一个基底上。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-12-16
publishedAt: 2026-12-16
tags: [git, 进阶, rebase]
draft: true
---

## 操作

```bash
git rebase --onto main develop feature-x
# 把 feature-x 上" develop 之后的提交"挪到 main 最新之上
```

典型场景：feature 基于旧 develop 开发，develop 已大改——把 feature 的独有提交整体搬到新 develop 上。

## 注意事项

- 操作前确保 feature 分支无未提交改动；冲突按 rebase 常规流程解决。
- 已推送的提交 rebase 后需 force-with-lease 强推。
- 已实测：本机临时仓库 rebase --onto 后提交顺序正确。
