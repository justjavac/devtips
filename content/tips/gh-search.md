---
title: "gh search：终端里搜 GitHub"
slug: gh-search
summary: "gh search repos/code 按星数、语言、关键词搜仓库和代码，找轮子不出终端。"
category: git-github
tools: ["gh"]
toolVersion: "gh 2.x"
verifiedAt: 2026-11-30
publishedAt: 2026-11-30
tags: [github, gh, 搜索]
draft: true
---

## 操作

```bash
gh search repos "static site generator" --language=rust --sort=stars
gh search code "verifiedAt" --repo=justjavac/devtips
```

## 注意事项

- code 搜索需要登录；结果默认 30 条，用 `--limit` 调整。
- 已实测：本机 `gh search repos` 正常返回结果列表。
