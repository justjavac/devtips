---
title: "git ls-files：看索引里到底跟踪了哪些文件"
slug: git-ls-files
summary: "git ls-files 列出 Git 跟踪的文件，误跟踪的敏感文件一清二楚。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-09-14
publishedAt: 2026-09-14
tags: [git, 索引, 排障]
draft: true
---

## 操作

```bash
git ls-files               # 列出所有被跟踪文件
git ls-files '*.env'       # 查是否误提交了密钥文件
git ls-files -o --exclude-standard   # 列出未跟踪且未被忽略的文件
```

## 注意事项

- 误跟踪的文件加进 .gitignore 后要用 `git rm --cached` 才停止跟踪。
- 已实测：本机输出正常。
