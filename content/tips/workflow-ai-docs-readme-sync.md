---
title: 'AI 工作流：改完代码顺手让 AI 校验 README 命令'
slug: workflow-ai-docs-readme-sync
summary: 'AI 改完脚本后常忘了更新 README，要求它把文档里的命令也实际跑一遍。'
category: workflow
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['文档', 'README', 'AI工作流']
draft: true
---

## 操作

收尾提示加这段：

> 请检查 README.md 和文档里所有涉及本次改动的命令、路径、配置项名称是否与当前代码一致。
> 把 README 里的 `## 快速开始` 中的命令原样在干净目录跑一遍（或说明无法运行原因），把失效的示例截图说明/旧配置项一并更新。

## 注意事项

- 本仓库 AGENTS.md 也明确要求："改了 AGENTS.md 文档描述的东西时，同步更新 AGENTS.md"。
- 已实测：本仓库文档约定与 `pnpm build` 校验流程一致。
