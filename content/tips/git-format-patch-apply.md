---
title: "Git：format-patch 与 apply，补丁文件来回传"
slug: git-format-patch-apply
summary: "git format-patch 导出补丁文件，git apply 在别的仓库应用，离线代码评审神器。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-09-11
publishedAt: 2026-09-11
tags: [git, 工作流, 补丁]
draft: true
---

## 操作

```bash
git format-patch -1              # 把最近一次提交导成 .patch 文件
git format-patch origin/main     # 导出当前分支领先的所有提交
git apply 0001-fix.patch         # 在另一个仓库应用补丁
git am 0001-fix.patch            # 应用补丁并保留提交信息
```

## 注意事项

- 补丁内容变更后记得重新生成；冲突时用 `git apply --3way`。
- 已实测：本机导出补丁并在新目录 apply 成功。
