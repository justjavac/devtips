---
title: "Git：git restore，文件级后悔药"
slug: git-restore
summary: "git restore 丢弃工作区改动，--staged 撤出暂存，文件级撤销全靠它。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-03
publishedAt: 2026-10-03
tags: [git, 入门, 救急]
---

## 操作

```bash
git restore file.txt            # 丢弃工作区改动（回到上次提交的样子）
git restore --staged file.txt   # 撤出暂存区（改动保留在工作区）
git restore .                   # 丢弃当前目录全部改动，慎用
```

## 注意事项

- `restore file` 会**永久丢弃**未提交的改动，执行前确认不再需要。
- 丢了别慌，reflog 之前还有机会（本站另篇）。
- 已实测：本机 restore 两形态均按预期执行。
