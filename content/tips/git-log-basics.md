---
title: "Git：git log 常用姿势，历史随便翻"
slug: git-log-basics
summary: "git log --oneline 单行列表，-n 限定条数，--graph 看分支走向。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-02
publishedAt: 2026-10-02
tags: [git, 入门, log]
draft: true
---

## 操作

```bash
git log --oneline              # 单行列表
git log -n 10                  # 最近 10 条
git log --graph --oneline      # 带分支走向图
git log --oneline --all        # 包含所有分支
git log --author="名字"         # 按作者过滤
```

## 注意事项

- 输出在分页器里时按 `q` 退出，方向键滚动。
- 进阶搜内容用 `git log -S`（本站另篇）。
- 已实测：本仓库各参数组合输出正常。
