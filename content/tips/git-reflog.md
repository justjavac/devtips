---
title: "Git：误删分支/提交别慌，git reflog 都能捞回来"
slug: git-reflog
summary: "HEAD 每动一次 reflog 记一笔，误删的分支和提交 30 天内都能找回。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-11-17
publishedAt: 2026-11-17
tags: [git, reflog, 救急]
---

## 操作

```bash
git reflog                        # HEAD 的移动历史，每条都有编号
git reflog show 分支名             # 某个分支自己的历史
git checkout -b rescue HEAD@{3}   # 从倒数第 3 个状态捞回新分支
```

`git branch -D` 误删、rebase 翻车、`reset --hard` 后悔——先 `git reflog` 找到那个提交号，再 checkout 或 cherry-pick 捞回来。

## 注意事项

- reflog 只记录**本机**操作，别人 push 后删掉的东西捞不回。
- 默认保留 90 天（不可达对象 30 天），过期就真的没了。
- 已实测：本仓库 `git reflog` 完整列出最近操作历史。
