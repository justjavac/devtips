---
title: 'Kimi CLI：初始化项目时自动生成 AGENTS.md 再人工修订'
slug: kimi-cli-init-agents-review
summary: '先让工具扫描仓库生成初版 AGENTS.md，再人工删掉废话与错误命令。'
category: ai-tools
tools: ['kimi-cli']
toolVersion: 'Kimi CLI 最新版'
verifiedAt: 2026-06-07
publishedAt: 2026-06-07
tags: ['kimi-cli', 'AGENTS.md', '效率']
draft: true
---

## 操作

新项目第一次接入 CLI 工具时：

1. 先跑一次 `/init`（或提示"扫描项目结构生成 AGENTS.md"）；
2. **逐条人工核对生成的命令**：跑一次它写的测试/构建命令，把跑不通的删掉；
3. 补上 AI 自己扫不出来的"隐性规矩"（例如：禁止提交 `.env`、每次改内容必须跑构建校验）。

## 注意事项

- 自动生成的文件常写成几百行 README 复述，精简到 50 行以内效果更好。
- 已实测：本仓库 AGENTS.md 中的构建与测试命令均已实机执行通过。
