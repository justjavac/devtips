---
title: 'TRAE：Builder 模式下从 0 搭项目脚手架的方法'
slug: trae-builder-mode-project-setup
summary: '用 TRAE Builder 起新项目时先定技术栈与目录骨架，再让它分模块填充。'
category: ai-tools
tools: ['trae']
toolVersion: 'TRAE 国内版'
verifiedAt: 2026-07-05
publishedAt: 2026-07-05
tags: ['trae', 'Builder', 'AI编程']
draft: true
---

## 操作

从 0 到 1 项目建议分三轮对话：

1. **第 1 轮定骨架**：指定技术栈（如"Rsbuild + React 19 + Tailwind"）和目录树要求，只让它生成配置文件与空页面路由；
2. **第 2 轮打通主链路**：实现最核心的一个页面/流程并跑起来；
3. **第 3 轮逐个加模块**：每次只加 1 个功能点，边加边在预览窗口验收。

## 注意事项

- 一口气让 AI 生成 20 个页面，中间某个报错会导致整个项目跑不起来。
- 本机已安装 TRAE 客户端（确认存在），具体模式入口名称以当前版本为准。
