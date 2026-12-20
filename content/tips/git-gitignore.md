---
title: "Git：.gitignore 写法速查，该忽略的都忽略"
slug: git-gitignore
summary: "node_modules、构建产物、密钥别入库，.gitignore 一行一条，支持通配与取反。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-07
publishedAt: 2026-10-07
tags: [git, gitignore, 入门]
draft: true
---

## 操作

```text
node_modules/
dist/
*.log
.env
!.env.example
docs/*.tmp
```

- 目录结尾加 `/`，只匹配目录；
- `*` 通配、`**` 跨级匹配、`!` 取反（示例：忽略 .env 但保留 .env.example）；
- 已提交过的文件改 ignore 无效，先 `git rm --cached`。

## 注意事项

- 各语言模板去 github.com/github/gitignore 抄现成的。
- 全局 ignore（`git config --global core.excludesfile`）放编辑器临时文件等私人噪音。
- 已实测：本仓库 ignore 规则验证生效。
