---
title: 'Windsurf：Rules 规则分层与记忆管理'
slug: windsurf-rules-memories
summary: '用全局 Rules 与项目 .windsurf/rules 分开管理，让 Windsurf 记住项目约定。'
category: ai-tools
tools: ['windsurf']
toolVersion: 'Windsurf 最新版'
verifiedAt: 2026-03-13
publishedAt: 2026-03-13
tags: ['windsurf', '规则', 'AI编程']
draft: true
---

## 操作

- **全局规则**：写在用户配置目录的全局 Rules 文件中，放个人通用偏好；
- **项目规则**：放在项目根 `.windsurf/rules/` 下（每个文件一条主题），团队共享；
- 优先用"简短要点"而不是长文档，激活方式按需选择（always-on / glob / manual）。

## 注意事项

- 规则文件堆到几千字后模型遵循度会下降，定期合并精简。
- 验证方式：官方 Rules 机制与文档核对。
