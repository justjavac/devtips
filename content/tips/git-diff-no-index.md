---
title: "git diff --no-index：不在仓库里也能对比两个目录"
slug: git-diff-no-index
summary: "git diff --no-index 对比任意两个文件夹或文件，不进 git 仓库也能用。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: [git, diff, 对比]
---

## 操作

```bash
git diff --no-index dirA dirB            # 对比两个目录（递归）
git diff --no-index --stat dirA dirB     # 只看改动概览
git diff --no-index file1.json file2.json
```

比 `fc` 强得多：彩色 diff、Git 风格 patch 输出，直接 `git apply` 还能打回去。

## 注意事项

- **有差异时退出码是 1**（与 0 不同的语义，不是报错）——脚本里用 `||` 兜住别误判失败，想保留退出码看是否有差异反而方便。
- 已实测：本机两目录对比，有差异时正常输出 diff 且退出码为 1。
