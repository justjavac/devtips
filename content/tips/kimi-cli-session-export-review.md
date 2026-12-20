---
title: 'Kimi CLI：把会话记录整理成团队可读的排障复盘'
slug: kimi-cli-session-export-review
summary: '让 CLI 把当前会话的结论和验证结果整理成 Markdown 复盘文档保存。'
category: ai-tools
tools: ['kimi-cli']
toolVersion: 'Kimi CLI 最新版'
verifiedAt: 2026-08-09
publishedAt: 2026-08-09
tags: ['kimi-cli', '复盘', '文档']
draft: true
---

## 操作

调试结束、问题已解决后发送：

> 请把这次排查过程整理成一份复盘笔记保存到 `docs/incidents/YYYY-MM-DD-topic.md`，包含：
> 1. 现象与影响范围
> 2. 根因（一句话说清）
> 3. 走了哪些弯路、为什么失败（2 条以内，帮后人避坑）
> 4. 最终改动文件与验证命令输出

## 注意事项

- 保存后删掉其中的内网 IP、Token 等敏感信息再提交到公开仓库。
