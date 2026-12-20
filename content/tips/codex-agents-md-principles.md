---
title: "Codex：AGENTS.md 先立两条原则——可读性优先、功能模块化"
slug: codex-agents-md-principles
summary: "项目动工前在 AGENTS.md 写入可读性优先与功能模块化两条原则，避免项目膨胀后没人看得懂。"
category: prompting
tools: ["codex"]
toolVersion: "Codex CLI（2026-11）"
verifiedAt: 2026-11-15
publishedAt: 2026-11-15
tags: [codex, AGENTS.md, 架构]
draft: true
---

## 操作

规划中的项目是个大项目？**动工前**在 `AGENTS.md` 里写下两条原则：

1. **可读性永远第一位**：项目扩张后复杂 Bug 才能定位，任何 agent（包括未来的你）接手都看得懂；
2. **功能模块化设计**：允许"过度工程化"，让所有 agent 都能快速理解仓库结构。

实践中 Codex 会自己拆分文件、整理目录、优化架构——只要原则在，它就不会把项目搞到"没人能看懂的程度"。

## 注意事项

- 原则要写在项目最早期，中途补写只能缓解、不能根治。
- 更极端的约束是"单一可读性"：连多 agent 协作都放弃，代码更偏向人类可读，适合小团队。
- 配套动作：持续追问"还有优化空间吗"——可读性、循环依赖、复杂度、架构健康，要一直问、一直重构。
