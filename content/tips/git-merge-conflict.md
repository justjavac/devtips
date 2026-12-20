---
title: "Git：合并冲突了？三步解决"
slug: git-merge-conflict
summary: "合并冲突别慌：git status 找文件，手动改冲突标记，add 后继续 merge。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-05
publishedAt: 2026-10-05
tags: [git, 合并, 救急]
---

## 操作

1. `git status` 看哪些文件冲突（标 both modified）；
2. 打开文件，冲突区被包在 `<<<<<<<`、`=======`、`>>>>>>>` 之间，改成想要的样子并删掉标记；
3. `git add 文件` → `git merge --continue`（或 `git commit`）完成。

不想合了随时 `git merge --abort` 回到合并前。

## 注意事项

- 冲突只是"两边都改了同一处"，逐段读清楚再选，别一键全留一边。
- 合并完跑一遍测试再 push。
- 已实测：本机制造冲突后完整走完解决流程。
