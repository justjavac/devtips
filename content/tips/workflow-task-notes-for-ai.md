---
title: 'AI 工作流：复杂任务用仓库里的 task.md 追踪进度'
slug: workflow-task-notes-for-ai
summary: '跨天/多会话任务把 TODO 写进文件，AI 每次开工先读它更新状态。'
category: workflow
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-07-25
publishedAt: 2026-07-25
tags: ['AI工作流', '任务管理', '上下文']
draft: true
---

## 操作

在项目根建 `TASK_NOTES.md`（任务结束可删）：

```markdown
# 目标
把 CLI 输出全部改为结构化 JSON 输出

## 进度
- [x] 调研所有 console.log 调用点（23 处）
- [x] 封装统一 outputJson() 工具
- [ ] 替换核心命令输出（进行中，已完成 5/23）
- [ ] 更新 README 示例

## 关键决策记录
- 错误信息写到 stderr，标准输出只放 JSON（方便 jq 管道）
```

每次新会话对 AI 说："先读 `TASK_NOTES.md` 和 git log 最近 3 条提交，告诉我下一步干什么。"

## 注意事项

- 任务收尾记得把这份临时文件删掉或归档，别长期留仓库。
