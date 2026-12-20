---
title: "git cherry-pick：把某个提交单独摘到当前分支"
slug: git-cherry-pick
summary: "cherry-pick 提交号把别的分支上的某个提交单独摘过来，hotfix 精准搬运。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-12-06
publishedAt: 2026-12-06
tags: [git, cherry-pick, 分支]
---

## 操作

```bash
git cherry-pick a1b2c3d          # 把指定提交摘到当前分支
git cherry-pick a1b2c3d -n       # 只应用改动不提交（自己再组织）
git cherry-pick a1b2c3d..e4f5g6h # 摘一段连续提交
```

典型场景：在 develop 上修了个 bug，main 也急需——不用合并整个分支，把那一个提交摘过来。

## 注意事项

- 摘过来的提交是**新提交**（哈希不同），原提交仍在原分支。
- 冲突时按提示解决后 `git cherry-pick --continue`，放弃用 `--abort`。
- 已实测：本仓库临时分支间摘取单个提交成功。
