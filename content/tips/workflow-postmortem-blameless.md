---
title: 'AI 工作流：事故复盘报告用 AI 做结构化整理'
slug: workflow-postmortem-blameless
summary: '把零散群聊记录和时间线交给 AI 整理成无指责复盘模板，人再补充根因判断。'
category: workflow
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-08-25
publishedAt: 2026-08-25
tags: ['复盘', 'AI工作流', '工程文化']
draft: true
---

## 操作

```text
请根据下面的事故沟通记录与时间线整理一份"无指责复盘（blameless postmortem）"草稿：
章节固定为：摘要 / 时间线（精确到分钟）/ 影响范围与数据损失 / 直接原因 / 系统性根因（流程或工具为什么没拦住）/ 行动项（每项有负责人角色与期限）。
不要指责个人，聚焦流程、监控与防护改进。信息缺失的地方标【待补充】，不要编造时间。
记录如下：……
```

## 注意事项

- 一定要把"精确时间"这类硬事实人工核对一遍，AI 容易把时间顺序顺错。
