---
title: "Git：git archive 导出干净源码压缩包"
slug: git-archive
summary: "git archive --format=zip 导出当前提交，不带 .git 目录与未提交文件。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-09-11
publishedAt: 2026-09-11
tags: [git, 工作流, 发布]
---

## 操作

```bash
git archive --format=zip -o src.zip HEAD
git archive --format=tar.gz -o src.tar.gz v1.0.0
```

交付给客户或打包部署时，只导出仓库里已提交的干净文件，不夹带工作区临时文件。

## 注意事项

- 未提交的新文件不会进包，导出前先 commit。
- 已实测：本机导出 zip 后文件列表与 HEAD 一致。
