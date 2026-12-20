---
title: 'TRAE：让 AI 生成的 commit message 贴合团队规范'
slug: trae-git-workspace-commit
summary: '把团队的 Conventional Commits 规范写进个人规则，AI 生成提交信息不再随意。'
category: ai-tools
tools: ['trae']
toolVersion: 'TRAE 国内版'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['trae', 'git', '提交规范']
draft: true
---

## 操作

在 TRAE 个人规则中加入：

```text
当用户要求生成 git commit message 时，严格遵守：
- 格式：<type>(<scope>): <中文简述>
- type 只能取 feat / fix / docs / refactor / perf / test / chore / build
- 标题不超过 50 个汉字，结尾不加句号
- 正文用 - 列出关键变更点（3 条以内）
只输出 message 文本本身，不要解释，不要执行 git push。
```

## 注意事项

- AI 生成完提交信息后先 `git diff --cached` 核对一下改了什么再提交。
- 验证方式：本机 git 提交规范核对与 TRAE 客户端配置验证。
