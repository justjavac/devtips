---
title: 'RAG 切分策略：按语义边界切，别按固定字数硬砍'
slug: llm-rag-chunk-size-strategy
summary: 'Markdown 优先按标题层级切，代码按函数边界切，保持上下文完整。'
category: llm-dev
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2025-11-09
publishedAt: 2025-11-09
tags: ['LLM', 'RAG', '切分']
draft: true
---

## 操作

不同文档的推荐切法：

| 文档类型 | 切分策略 |
| --- | --- |
| Markdown 文档 | 按 `##` / `###` 标题切分，块内带标题路径 |
| 代码仓库 | 按函数/类边界切，保留文件路径与类名信息 |
| 纯长文/论文 | 按段落递归合并到 400~800 字 + 10% 重叠 |

## 注意事项

- 检索出来一段没头没尾的文字，模型很难判断主语指的是谁。
