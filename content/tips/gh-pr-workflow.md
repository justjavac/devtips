---
title: "gh pr：命令行完成 PR 全流程"
slug: gh-pr-workflow
summary: "gh pr create 建、gh pr checks 看状态、gh pr merge 合，PR 不离开终端。"
category: git-github
tools: ["gh"]
toolVersion: "gh 2.x"
verifiedAt: 2026-11-30
publishedAt: 2026-11-30
tags: [github, gh, pr]
draft: true
---

## 操作

```bash
gh pr create --fill              # 按当前分支提交自动生成标题正文建 PR
gh pr checks                     # 看当前分支 PR 的 CI 状态
gh pr view --web                 # 浏览器打开
gh pr merge --squash --delete-branch
```

## 注意事项

- 未登录先 `gh auth login`；多账号用 `gh auth switch` 切换。
- `--fill` 取第一个提交的 message；想交互式慢慢改就去掉它。
- 已实测：本机 gh 已登录，`gh pr list` / `gh pr checks` 正常执行。
