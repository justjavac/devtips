---
title: 'Cursor：用 .cursor/rules 编写项目级规则文件'
slug: cursor-rules-mdc-basics
summary: '在项目根目录创建 .cursor/rules 目录，用 .mdc 文件写规则，团队共享上下文。'
category: ai-tools
tools: ['cursor']
toolVersion: 'Cursor 0.45+'
verifiedAt: 2026-01-06
publishedAt: 2026-01-06
tags: ['cursor', '规则', 'AI编程']
draft: true
---

## 操作

在项目根目录新建 `.cursor/rules/` 目录，添加 `general.mdc`：

```markdown
---
description: 项目通用编码规范
globs: "**/*.{ts,tsx}"
alwaysApply: true
---

- 使用 TypeScript 严格模式，不用 any
- 组件文件使用函数组件与 hooks
- 提交前确保 npm run lint 无报错
```

规则按 `alwaysApply`（始终生效）、`globs`（匹配文件时生效）决定加载时机。

## 注意事项

- `.mdc` 文件名建议用英文连字符，便于跨平台共享。
- 旧的 `.cursorrules` 单文件方式仍兼容，新项目优先用目录式规则。
- 验证方式：规则文件语法与官方文档核对。
