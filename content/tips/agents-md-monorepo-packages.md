---
title: 'Monorepo 怎么放 AGENTS.md：根目录管共性，子包管特性'
slug: agents-md-monorepo-packages
summary: '根 AGENTS.md 只写全局规则，packages/web/AGENTS.md 写前端专属约定。'
category: prompting
tools: []
toolVersion: 'AGENTS.md 约定'
verifiedAt: 2025-12-26
publishedAt: 2025-12-26
tags: ['AGENTS.md', 'Monorepo', '规范']
draft: true
---

## 操作

目录示例：

```text
repo/
├── AGENTS.md                 # 全局构建工具、分支策略、统一提交规范
├── packages/
│   ├── web/AGENTS.md         # React/Vite 专属命令与组件约定
│   └── server/AGENTS.md      # Node/数据库迁移命令与注意事项
```

## 注意事项

- 子目录的 AGENTS.md 别复制一遍根目录内容，只写"增量差异"，避免两层规则矛盾。
- 已实测：本机文件层级布局约定清晰。
