---
title: '提示词：善用"负面清单"收敛 AI 的自由发挥'
slug: context-negative-constraints
summary: '写明"不要新增依赖/不要改接口/不要动样式"，AI 的改动范围立刻收敛。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-02-25
publishedAt: 2026-02-25
tags: ['prompt', '约束', '效率']
draft: true
---

## 操作

给改动任务加上负面清单块：

```text
限制（违反任意一条即视为失败）：
- 不得新增 package.json 依赖
- 不得修改公开导出函数的名称与参数顺序
- 不得改动本次任务无关的文件
- 不得删除现有日志和注释（除非与旧逻辑冲突）
```

## 注意事项

- 负面清单控制在 3~5 条最关键的，列 20 条反而稀释重点。
- 任务结束后用 `git diff --stat` 对照负面清单检查。
