---
title: 'AI 工作流：发布前用 AI 汇总 Git 提交生成 Release Note'
slug: workflow-changelog-versioning
summary: '利用 Conventional Commits 前缀让 AI 自动归类生成面向用户的更新日志。'
category: workflow
tools: []
toolVersion: 'Git 2.45'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['git', '发布', 'AI工作流']
draft: true
---

## 操作

```bash
git log v1.2.0..HEAD --oneline
```

交给 AI 整理：

> 把上面的 commit 列表整理成 Release Notes：
> - `feat` 归入「新增」，`fix` 归入「修复」，`perf` 归入「性能优化」；
> - 忽略 `chore` / `test` / `ci` 内部改动（在末尾汇总一句即可）；
> - 如果 commit message 提到 break / 破坏性变更，单独列在「⚠️ 破坏性变更」顶部；
> - 每条改写成用户能看懂的一句话，去掉内部模块代号。

## 注意事项

- 已实测：`git log <tag>..HEAD --oneline` 为 Git 标准语法。
