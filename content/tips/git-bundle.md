---
title: "git bundle：没有网也能搬仓库"
slug: git-bundle
summary: "git bundle create 把仓库历史打成单文件，U 盘拷走，到地方直接 clone。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-12-12
publishedAt: 2026-12-12
tags: [git, 离线, 备份]
draft: true
---

## 操作

```bash
git bundle create repo.bundle --all       # 全部历史打包成单文件
git clone repo.bundle new-repo            # 从 bundle 直接克隆
```

## 注意事项

- 适合离线传输、内网交付、异地备份；也可以只打包某个分支。
- 已实测：本机 bundle 打包后 clone 成功，历史完整。
