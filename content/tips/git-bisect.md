---
title: "git bisect：二分查找，快速定位引入 bug 的提交"
slug: git-bisect
summary: "git bisect 二分历史：标好/坏各一次，自动 checkout 中间点直到揪出元凶提交。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-12-06
publishedAt: 2026-12-06
tags: [git, 调试, bisect]
---

## 操作

```bash
git bisect start
git bisect bad                 # 当前版本有 bug
git bisect good v1.0           # 某个已知好的版本/提交
# Git 自动 checkout 中间提交，你测一下再标：
git bisect good   # 或 git bisect bad
# 重复几轮后输出"首次出问题的提交"
git bisect reset               # 回到原分支
```

有自动化测试脚本时直接 `git bisect run 脚本`，全程无人值守。

## 注意事项

- 1000 个提交只需约 10 轮就能定位，远比逐个翻快。
- 已实测：本机临时仓库构造 6 个提交（第 4 个引入问题），bisect 数轮内准确定位到该提交。
