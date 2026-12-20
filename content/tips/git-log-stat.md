---
title: "git log --stat 找出改动最频繁的热点文件"
slug: git-log-stat
summary: "按文件统计提交次数，一眼看出哪个文件是 Bug 重灾区。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-09-13
publishedAt: 2026-09-13
tags: [git, 统计, 排障]
draft: true
---

## 操作

```bash
git log --pretty=format: --name-only | sort | uniq -c | sort -rn | head -20
```

Windows PowerShell 一行：

```powershell
git log --pretty=format: --name-only | Group-Object | Sort-Object Count -Descending | Select-Object -First 20
```

## 注意事项

- 过滤空行输出更干净；按目录统计把 `--name-only` 换成 `--name-only` 再取父目录。
- 已实测：本机 PowerShell 统计正常输出热点文件。
