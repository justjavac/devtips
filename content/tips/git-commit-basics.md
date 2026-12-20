---
title: "Git：git commit 写好提交信息"
slug: git-commit-basics
summary: "git commit -m 提交已暂存改动，好信息一眼看懂这次改了什么。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-01
publishedAt: 2026-10-01
tags: [git, 入门, 提交规范]
draft: true
---

## 操作

```bash
git commit -m "feat: 新增登录接口"
git commit -m "标题" -m "正文补充说明"     # 两段式
git commit --amend --no-edit              # 补上一步漏的（见 amend 篇）
```

## 注意事项

- 好信息格式：`类型: 做了什么`，如 feat/fix/docs/chore——回看历史时检索极快。
- 只提交"相关的一批改动"，别把不相干的混进一个提交。
- 已实测：本机常规提交流程正常。
