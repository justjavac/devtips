---
title: 'Cursor：Rules 文件太长会稀释约束力'
slug: cursor-rule-token-budget
summary: '把几百行编码规范精简成 20 条硬规则，比整本手册塞进去更听话。'
category: ai-tools
tools: ['cursor']
toolVersion: 'Cursor 1.x'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['cursor', '规则', 'token']
draft: true
---

## 操作

精简项目规则的三个动作：

1. 删掉"写整洁的代码""注意性能"这种无法客观判定的废话，换成具体的（"禁止在组件内发起裸 fetch，必须走 src/api 模块"）；
2. 删除 ESLint / Prettier 已经能强制约束的规则（工具管代码格式，规则管架构约定）；
3. 长文档拆成 `globs` 定向规则，只在改对应文件时加载。

## 注意事项

- 已经由 linter 保证的东西写进 AI 规则里，只会白白占用上下文。
- 验证方式：规则文件编写实践与官方说明核对。
