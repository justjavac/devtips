---
title: "Git：push 被拒绝了？--force-with-lease 是安全版强推"
slug: git-push-force-with-lease
summary: "强推用 --force-with-lease 而非 --force：远程有别人新提交时会拒绝，不会覆盖他人工作。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-06
publishedAt: 2026-10-06
tags: [git, 远程, 协作]
draft: true
---

## 操作

```bash
git push --force-with-lease
git push -u origin feature-x    # 首次推送并建立跟踪
```

## 注意事项

-  Amend / rebase 之后必须强推，`--force-with-lease` 在远程被他人更新时会失败——这正是要的保护。
- 公共分支（main）别强推，团队协作红线。
- 已实测：本机 `--force-with-lease` 在普通推送场景语法与行为验证正常。
