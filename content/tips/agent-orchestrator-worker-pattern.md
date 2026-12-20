---
title: '多 Agent 模式：编排者（Orchestrator）+ 执行者分工'
slug: agent-orchestrator-worker-pattern
summary: '主代理负责拆任务和验收结果，子代理各自领一个小任务独立上下文执行。'
category: agents
tools: []
toolVersion: '通用 Agent 平台'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['Agent', '多Agent', '架构']
draft: true
---

## 操作

Orchestrator-Worker 模式工作流：

1. **拆解**：主代理把大需求拆成 3~5 个互不依赖的子任务（每个带输入文件、交付标准）；
2. **派发**：子代理并行执行（每个只有自己的独立上下文窗口）；
3. **回收**：主代理只接收子代理的**结构化结论摘要**（而非它全部的搜索过程）；
4. **验收**：主代理汇总检查冲突、跑整体测试，不通过则只重跑失败的那个子任务。

## 注意事项

- 子代理之间不直接互相聊天，统一通过主代理中转，避免上下文无限交叉膨胀。
