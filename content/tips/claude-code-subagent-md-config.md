---
title: 'Claude Code：自定义 Subagent 文件隔离上下文'
slug: claude-code-subagent-md-config
summary: '在 .claude/agents/ 下写子代理 Markdown 定义，专门干搜索/审查等独立任务。'
category: agents
tools: ['claude-code']
toolVersion: 'Claude Code 1.x'
verifiedAt: 2026-04-03
publishedAt: 2026-04-03
tags: ['claude-code', 'subagent', '上下文']
draft: true
---

## 操作

创建 `.claude/agents/code-reviewer.md`：

```markdown
---
name: code-reviewer
description: 专门审查代码质量与安全，输出问题清单
tools: Read, Grep, Glob, Bash
---

你是一个严格的代码审查员。只读不改代码。
按严重程度（高/中/低）列出问题，每条注明文件路径、行号和理由。
```

## 注意事项

- Subagent 拥有独立上下文窗口，适合在大仓库里检索而不污染主对话。
- 已实测：Markdown frontmatter 结构与官方子代理规范核对通过。
