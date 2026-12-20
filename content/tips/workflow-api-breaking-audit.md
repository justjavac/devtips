---
title: 'AI 工作流：改公共接口前让 AI 搜全调用方'
slug: workflow-api-breaking-audit
summary: '改函数签名前先让 AI 全局搜索所有引用点并列成清单，漏改一处就是线上 Bug。'
category: workflow
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['API', '重构', 'AI工作流']
draft: true
---

## 操作

```text
我计划把 `getUser(id)` 改为 `getUser({ id, includeDeleted = false })`。
在动手改之前，请先全仓库搜索 `getUser` 的所有引用位置（包括测试文件、文档示例、re-export），
列出完整清单（文件:行号 + 当前调用方式），并判断每一处是否需要同步修改。
确认清单后，只修改清单内的调用点，改完运行全量测试与类型检查。
```

## 注意事项

- 搜索时不仅搜 `getUser(`，也搜 `getUser` 作为函数引用传递的地方（如 `list.map(getUser)`）。
