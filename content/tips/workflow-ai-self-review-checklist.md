---
title: 'AI 工作流：提交前让 AI 按清单自检'
slug: workflow-ai-self-review-checklist
summary: '把常见翻车点写成 5 条自检清单，让 AI 交差前先逐项回答。'
category: workflow
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-03-29
publishedAt: 2026-03-29
tags: ['code-review', 'AI工作流', '质量']
draft: true
---

## 操作

把这段放进项目的 `AGENTS.md` 或每次收尾提示：

```text
任务结束前请逐条回答：
1. 是否所有新增代码都有对应测试？测试是否实际跑过（贴命令与结果）？
2. 是否有调试用的 console.log / 临时注释代码残留？
3. 是否有硬编码的路径、密码或 IP？
4. git diff 中是否有与本任务无关的文件改动？
5. 失败路径（异常/超时/空值）是否处理？
```

## 注意事项

- 自检只是第一道筛子，重要改动仍需人看 diff。
