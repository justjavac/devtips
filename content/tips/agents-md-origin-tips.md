---
title: 'AGENTS.md 规范：给所有编程 Agent 一个统一入口'
slug: agents-md-origin-tips
summary: '一个纯 Markdown 文件告诉不同 AI 编程助手怎么构建、测试你的仓库。'
category: prompting
tools: []
toolVersion: 'AGENTS.md 开放约定'
verifiedAt: 2025-12-09
publishedAt: 2025-12-09
tags: ['AGENTS.md', '规范', 'AI编程']
draft: true
---

## 操作

AGENTS.md 就是放在仓库根目录的标准说明文件（与 README 并列），推荐包含四块：

1. **项目概述**：一句话说清技术栈与目录结构；
2. **命令**：安装、构建、测试、代码检查的确切命令；
3. **代码风格**：命名、文件组织、错误处理约定；
4. **PR/提交规范**：提交信息格式、哪些文件不要改。

## 注意事项

- 不同工具对 AGENTS.md / CLAUDE.md / GEMINI.md 的兼容方式不同，现在很多主流工具原生支持 AGENTS.md。
- 已实测：本仓库根目录 AGENTS.md 即遵循该结构。
