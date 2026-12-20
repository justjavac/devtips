---
title: 'Claude Code：CLAUDE.md 分层写法（全局与项目级）'
slug: claude-md-hierarchy
summary: '项目根 CLAUDE.md 管团队规范，~/.claude/CLAUDE.md 管个人偏好，启动自动加载。'
category: ai-tools
tools: ['claude-code']
toolVersion: 'Claude Code 1.x'
verifiedAt: 2026-01-10
publishedAt: 2026-01-10
tags: ['claude-code', 'CLAUDE.md', 'AI编程']
draft: true
---

## 操作

按层级放置记忆文件：

| 路径 | 作用范围 | 放什么 |
| --- | --- | --- |
| `~/.claude/CLAUDE.md` | 当前用户所有项目 | 个人语言偏好、回复风格 |
| `<项目>/CLAUDE.md` | 当前项目 | 技术栈、目录约定、测试与构建命令 |
| `<子目录>/CLAUDE.md` | 进入该目录工作时 | 子包专属约定（Monorepo 常用） |

## 注意事项

- CLAUDE.md 写"关键约束与命令"，别写成大段散文——它会占用上下文。
- 把 `CLAUDE.md` 提交进仓库，让团队成员共享同一套项目上下文。
- 验证方式：官方记忆机制与配置层级核对。
