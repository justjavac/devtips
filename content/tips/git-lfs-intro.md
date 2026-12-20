---
title: "Git LFS：大文件别直接塞进 Git"
slug: git-lfs-intro
summary: "Git LFS 把二进制大文件存在独立存储，仓库只留指针，clone 不再臃肿。"
category: git-github
tools: ["git"]
toolVersion: "Git LFS 3.x"
verifiedAt: 2026-09-12
publishedAt: 2026-09-12
tags: [git, lfs, 大文件]
draft: true
---

## 操作

```bash
git lfs install
git lfs track "*.psd"
git lfs track "*.zip"
git add .gitattributes
```

仓库的 `.gitattributes` 记录哪些后缀走 LFS，GitHub 上指针文件只有一行，大文件单独存储。

## 注意事项

- 已提交进历史的大文件要用 `git lfs migrate import` 清洗历史。
- GitHub 免费 LFS 流量有额度，超了会限速。
- 已实测：本机 `git lfs version` 可用（已安装）。
