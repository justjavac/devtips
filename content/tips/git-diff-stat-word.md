---
title: "git diff --stat 先看概览，--word-diff 看词级差异"
slug: git-diff-stat-word
summary: "git diff --stat 先看改了哪些文件多少行，--word-diff 词级高亮看细节。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-12-01
publishedAt: 2026-12-01
tags: [git, diff, 效率]
draft: true
---

## 操作

```bash
git diff --stat                 # 每个文件的增删行数概览
git diff --word-diff            # 词级差异（一行内改了哪几个词）
git diff --cached --stat        # 已暂存（staged）内容的概览
```

大改动先 `--stat` 看范围，再 `--word-diff` 精读关键文件。

## 注意事项

- `--stat` 宽度自适应终端，配 `--stat=120` 固定宽度方便截图分享。
- 已实测：本仓库 `git diff --cached --stat` 输出正常。
