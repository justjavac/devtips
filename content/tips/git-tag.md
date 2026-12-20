---
title: "git tag：给重要提交打上版本标签"
slug: git-tag
summary: "git tag -a 打附注标签标记发布点，push 标签供他人获取，删错标签有补救。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-12-06
publishedAt: 2026-12-06
tags: [git, tag, 发布]
---

## 操作

```bash
git tag -a v1.0.0 -m "首个正式版"     # 附注标签（推荐，带说明和作者信息）
git tag                               # 列出所有标签
git push origin v1.0.0                # 推送单个标签
git push origin --tags                # 推送全部标签
git tag -d v1.0.0                     # 删除本地标签
git push origin :refs/tags/v1.0.0     # 删除远程标签
```

## 注意事项

- 轻量标签（`git tag v1.0.0`）只是指针，正式发布用 `-a` 附注标签。
- 已实测：本仓库临时标签创建、列出、删除流程正常。
