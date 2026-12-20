---
title: "gh api + --jq：GitHub 数据随便取"
slug: gh-api-jq
summary: "gh api 打 REST 接口自动带认证，--jq 直接提取字段，脚本取数零依赖。"
category: git-github
tools: ["gh"]
toolVersion: "gh 2.x"
verifiedAt: 2026-11-30
publishedAt: 2026-11-30
tags: [github, gh, api]
---

## 操作

```bash
gh api user --jq .login
gh api repos/justjavac/devtips --jq '.stargazers_count'
gh api 'repos/justjavac/devtips/commits?per_page=3' --jq '.[].sha'
```

gh 自动带认证，`--jq` 是内置的 jq——取 star 数、提交列表、release 信息都是一行。

## 注意事项

- 分页默认 30 条，加 `?per_page=100`；要全量用 `--paginate`。
- 已实测：本机 `gh api user --jq .login` 返回 justjavac，commits 接口正常返回。
