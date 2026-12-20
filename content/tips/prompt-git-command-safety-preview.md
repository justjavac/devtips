---
title: '提示词：让 AI 给 Git 命令必须先给"预览版"'
slug: prompt-git-command-safety-preview
summary: '对破坏性 Git 操作，要求先给只读检查命令和回退方案再给执行命令。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['prompt', 'git', '安全']
draft: true
---

## 操作

在 AGENTS.md 或对话里立规矩：

```text
凡涉及 reset --hard、clean -f、branch -D、rebase、push --force 的建议：
1. 必须先给出等价的只读预览命令（如 git status、git log、git clean -n），让我确认影响范围；
2. 附带一条"执行出错后如何恢复"的命令（如 git reflog 找回提交）；
3. 未经我明确确认，不要直接执行。
```

## 注意事项

- 这条规则同样适用让 AI 写 shell 脚本给你用。
