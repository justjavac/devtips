---
title: "Git：git show 看单次提交的完整内容"
slug: git-show
summary: "git show 提交号 显示该提交的元信息、message 与完整 diff，不用 log + diff 两步。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-02
publishedAt: 2026-10-02
tags: [git, 入门]
draft: true
---

## 操作

```bash
git show HEAD            # 看最近一次提交
git show a1b2c3d         # 看指定提交
git show HEAD~2          # 往前数第 2 个提交
git show HEAD --stat     # 只看改了哪些文件（概览）
```

## 注意事项

- HEAD、分支名、提交号混着用都行。
- 已实测：本机 `git show --stat` 输出正常。
