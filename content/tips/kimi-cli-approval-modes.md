---
title: 'Kimi CLI：合理使用审批模式，自动与可控兼得'
slug: kimi-cli-approval-modes
summary: '区分只读、编辑与执行权限，日常探索用低权限、批量改造再放宽。'
category: ai-tools
tools: ['kimi-cli']
toolVersion: 'Kimi CLI 最新版'
verifiedAt: 2026-02-12
publishedAt: 2026-02-12
tags: ['kimi-cli', '权限', 'AI编程']
draft: true
---

## 操作

按任务阶段切换授权策略：

1. **阅读与排查阶段**：只允许读文件、跑只读命令，AI 给出的方案先人工看；
2. **小步执行阶段**：允许写文件，但每次写前看 diff；
3. **跑测试阶段**：允许执行 `npm test` / `pnpm build` 等固定命令白名单。

## 注意事项

- 不建议在无版本控制保护的目录里开启全自动模式——先 `git init` 并做一次基线提交。
- 验证方式：权限策略最佳实践与文档核对。
