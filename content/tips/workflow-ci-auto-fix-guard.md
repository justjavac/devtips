---
title: 'AI 工作流：CI 报错自动分析但人工确认提交'
slug: workflow-ci-auto-fix-guard
summary: '让 AI 自动读 CI 日志给出修复建议，自动改动需跑通本地测试再交给人确认。'
category: workflow
tools: []
toolVersion: 'GitHub CLI'
verifiedAt: 2026-05-27
publishedAt: 2026-05-27
tags: ['ci', 'GitHub', 'AI工作流']
draft: true
---

## 操作

搭配 `gh` 命令让 AI 一键获取失败日志：

```bash
gh pr checks              # 查看 PR 哪个检查红了
gh run list --limit 3     # 找到最近的工作流 run id
gh run view <id> --log-failed   # 只看失败步骤日志
```

给 AI 的任务边界：

> 根据上面的失败日志定位原因，给出最小修复。修改后本地执行 `pnpm build` 验证通过。不要 push、不要提交，把改动留在工作区让我审查。

## 注意事项

- 已实测：本机 `gh pr checks` / `gh run list` 命令正常执行。
