---
title: 'AI 工作流：重构前先锁死"行为不变"基线'
slug: workflow-refactor-guard-tests
summary: '让 AI 重构老代码前先跑一遍现有测试或接口快照，确认行为没变。'
category: workflow
tools: []
toolVersion: 'Git 2.45'
verifiedAt: 2026-04-27
publishedAt: 2026-04-27
tags: ['重构', '测试', 'AI工作流']
draft: true
---

## 操作

给 AI 的重构铁律：

1. 重构前先跑一次现有测试，确认基线是绿的（红的是先有 Bug，另案处理）；
2. 如果没有测试，先让 AI 只写"现状快照测试"（记录当前函数对典型输入的实际输出，即使不够优雅也照实记录）；
3. 纯重构改动里不允许顺带改业务逻辑，注释与说明文字除外。

## 注意事项

- 用 `git diff --stat` 确认只有预期文件被改动。
