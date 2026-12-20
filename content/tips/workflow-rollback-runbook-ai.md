---
title: 'AI 工作流：上线方案里强制要求写回滚步骤'
slug: workflow-rollback-runbook-ai
summary: '凡涉及部署/配置/数据库改动的方案，让 AI 必须附带可执行的回滚 Runbook。'
category: workflow
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-08-22
publishedAt: 2026-08-22
tags: ['AI工作流', '发布', '稳定性']
draft: true
---

## 操作

让 AI 输出上线/发布方案时带上这段格式要求：

```text
请按以下五节输出上线手册：
1. 上线前置条件（备份、监控告警正常、依赖服务版本）
2. 逐步执行命令（每条命令标注预期输出，失败即停止）
3. 验证指标（看哪个接口/指标确认上线成功，观察多久）
4. 回滚步骤（明确到具体的 git revert / 配置还原命令）
5. 不可逆风险点（如已执行的删表/改表语句无法简单回滚）
```

## 注意事项

- 涉及数据库 Schema 变更时，回滚必须前向兼容（新表留着不删、先回滚代码）。
