---
title: 'GitHub Copilot：把边界清楚的 Issue 指派给 Coding Agent'
slug: copilot-coding-agent-issues
summary: '把独立小任务写成明确验收标准的 Issue，指派给 Copilot 让它开 Draft PR。'
category: ai-tools
tools: ['copilot']
toolVersion: 'GitHub Copilot Coding Agent'
verifiedAt: 2026-07-02
publishedAt: 2026-07-02
tags: ['copilot', 'Issue', 'AI编程']
draft: true
---

## 操作

适合指派给云端 Coding Agent 的任务特征：

1. **范围小**：只改一两个模块（改文案、补错误码映射、加单元测试、更新依赖小版本）；
2. **Issue 描述完整**：现象、期望行为、相关文件路径、测试命令全写清；
3. 在 Issue 右侧 Assignees 选择 **Copilot**，它会自动开 Draft PR 并在完成后请求你 Review。

## 注意事项

- 不要指派涉及内部机密或需要复杂人工判断的产品决策。
- 验证方式：GitHub Coding Agent 官方流程核对。
