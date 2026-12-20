---
title: '提示词四要素：角色、上下文、任务、输出格式'
slug: prompt-role-context-task-format
summary: '写提示词按四段式组织，结构清楚比堆"你是世界顶级专家"有效得多。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-02-19
publishedAt: 2026-02-19
tags: ['prompt', '模板', '效率']
draft: true
---

## 操作

直接套这个骨架：

```text
【角色】你是一位有 10 年经验的 Node.js 后端工程师。
【上下文】我们在维护 Express 4 服务，数据库是 PostgreSQL，ORM 用 Knex。
【任务】为订单查询接口加分页，支持按创建时间过滤。
【输出格式】给出改动的完整函数代码 + 一段说明时间复杂度的文字，不要寒暄。
```

## 注意事项

- "输出格式"写得越具体，后期整理越省事。
- 角色设定只是辅助，上下文里的真实约束（版本号、库名）才最值钱。
