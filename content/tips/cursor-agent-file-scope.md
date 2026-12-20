---
title: 'Cursor：Agent 模式下限制单次改动文件数'
slug: cursor-agent-file-scope
summary: '在 Cursor Agent 提示里先圈定目标文件列表，避免它顺手重构半个项目。'
category: ai-tools
tools: ['cursor']
toolVersion: 'Cursor 1.x'
verifiedAt: 2026-04-06
publishedAt: 2026-04-06
tags: ['cursor', 'Agent', '工作流']
draft: true
---

## 操作

在 Agent 提示词中明确写：

```text
本次只允许修改以下文件：
- src/components/SearchBox.tsx
- src/hooks/useSearch.ts
如果确实需要新增文件或修改其他文件，先停下来向我说明理由并等我确认。
完成修改后列出所有改动的文件及原因。
```

## 注意事项

- 未授权扩文件是 AI 编程最常见的"改动爆炸"来源之一。
- 验证方式：提示词工作流方法，实机项目使用验证。
