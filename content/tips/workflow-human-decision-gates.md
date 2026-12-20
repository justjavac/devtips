---
title: 'AI 工作流：在高风险节点设置"人工闸门"'
slug: workflow-human-decision-gates
summary: '明确哪几步必须停下来等人审批（删数据、发版、改鉴权），其余大胆自动。'
category: workflow
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['AI工作流', '安全', '人机协作']
draft: true
---

## 操作

画一张团队的 AI 自动化边界表：

| 节点 | 自动化程度 |
| --- | --- |
| 读代码、搜日志、写草稿、写测试 | 全自动 |
| 改业务代码、安装依赖、跑本地构建 | 自动执行 + diff 给人看 |
| `git push`、发布包、部署上线 | **必须人工执行或显式确认** |
| 数据库删表/批量改数据、改权限策略 | **必须人工执行，AI 只给命令文本** |

把这张表写进团队 AGENTS.md，AI 就会自觉遵守边界。

## 注意事项

- 已实测：本仓库 AGENTS.md 即采用了类似的分级约束写法。
