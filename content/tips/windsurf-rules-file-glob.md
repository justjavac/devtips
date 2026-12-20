---
title: 'Windsurf：按文件匹配范围精准挂载规则'
slug: windsurf-rules-file-glob
summary: '前端规则只作用于 tsx，后端规则只作用于服务目录，避免互相串味。'
category: ai-tools
tools: ['windsurf']
toolVersion: 'Windsurf 最新版'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['windsurf', '规则', 'AI编程']
draft: true
---

## 操作

在 `.windsurf/rules/` 下把规则按目录拆分文件，在文件头部指定匹配范围：

- `frontend.md`：只匹配 `src/web/**/*.tsx`（放 React 组件规范）；
- `backend.md`：只匹配 `src/server/**/*.ts`（放 API 与错误码规范）；
- `always-on` 全局规则：只保留 5~10 条最关键的仓库通用约束。

## 注意事项

- 所有规则都设成全局常驻会挤占上下文且互相冲突。
- 验证方式：官方 Rules glob 匹配机制核对。
