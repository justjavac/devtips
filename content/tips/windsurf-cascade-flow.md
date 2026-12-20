---
title: 'Windsurf：Cascade 长任务分阶段推进'
slug: windsurf-cascade-flow
summary: '在 Cascade 中先让它列待办清单并逐步勾选完成，长链路任务不易跑偏。'
category: ai-tools
tools: ['windsurf']
toolVersion: 'Windsurf 最新版'
verifiedAt: 2026-04-09
publishedAt: 2026-04-09
tags: ['windsurf', 'Cascade', '工作流']
draft: true
---

## 操作

对多步骤任务，开局发送：

```text
先输出一个不超过 8 项的实施清单（checklist），然后逐项执行：
每完成一项就把清单里对应项标记为完成，并跑一遍相关测试确认无误后再进入下一项。
遇到需求不明确的地方停下来问我。
```

## 注意事项

- 清单项尽量控制在"改一两个文件 + 可验证"的粒度。
- 验证方式：Cascade 交互工作流与文档核对。
