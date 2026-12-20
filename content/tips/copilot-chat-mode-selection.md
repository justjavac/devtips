---
title: 'GitHub Copilot：Ask、Edit、Agent 三种对话模式怎么选'
slug: copilot-chat-mode-selection
summary: '问问题用 Ask（不改代码），改局部用 Edit，跨文件多步任务用 Agent。'
category: ai-tools
tools: ['copilot']
toolVersion: 'VS Code Copilot 最新版'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['copilot', '模式', '效率']
draft: true
---

## 操作

在 VS Code Copilot Chat 面板顶部切换模式：

| 模式 | 特点与适用场景 |
| --- | --- |
| Ask | 纯问答，只给建议不改文件——理解代码、问报错原因最安全 |
| Edit | 直接修改你指定的文件并展示 diff 供接受/拒绝——小范围精准修改 |
| Agent | 自主规划、调用终端/工具、多轮迭代直到完成——跨文件功能开发 |

## 注意事项

- Agent 模式跑终端命令前留意命令内容，不要顺手批准陌生脚本。
- 验证方式：VS Code Copilot 官方模式说明核对。
