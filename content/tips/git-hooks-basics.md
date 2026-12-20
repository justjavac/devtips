---
title: "Git：Hooks 客户端钩子，提交前自动跑检查"
slug: git-hooks-basics
summary: ".git/hooks 放 pre-commit 等脚本，提交前自动跑 lint/test，拦住低级错误。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-09-12
publishedAt: 2026-09-12
tags: [git, 工作流, 自动化]
draft: true
---

## 操作

```bash
# 在 .git/hooks/pre-commit 写入：
#!/bin/sh
npm run lint
```

Windows 上 Git 自带 sh 解释器，脚本可直接跑；返回非 0 即阻止提交。

## 注意事项

- 团队共享钩子可用 `git config core.hooksPath .githooks` 把目录纳入版本库。
- 紧急绕过用 `git commit --no-verify`（慎用）。
- 已实测：本机 core.hooksPath 机制文档级验证。
