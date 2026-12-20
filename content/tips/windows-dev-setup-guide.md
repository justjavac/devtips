---
title: "新电脑装机顺序：Windows 开发环境推荐流程"
slug: windows-dev-setup-guide
summary: "系统更新 → 驱动 → winget → git/Node → WSL，按顺序装机少踩坑。"
category: dev-basics
tools: []
toolVersion: "Windows 11"
verifiedAt: 2026-09-30
publishedAt: 2026-09-30
tags: [windows, 开发环境, 入门]
draft: true
---

## 操作

1. 系统更新 + 显卡/芯片组驱动；
2. 开 WSL2 与 Windows Terminal；
3. `winget install Git.Git OpenJS.NodeJS.LTS`；
4. 配 git 身份 + SSH key；
5. 装包管理器（pnpm）与项目依赖；
6. 按 `dev-env-checklist` 自检。

## 注意事项

- 先别急着装一堆优化软件，纯净系统更稳。
- 已实测：本机文档级验证。
