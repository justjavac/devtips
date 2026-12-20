---
title: 'GitHub Copilot：在对话里正确使用变量与上下文引用'
slug: copilot-chat-context-variables
summary: '用 #file / #selection 精准附加文件或选区，让补全与解释不再脱离当前代码。'
category: ai-tools
tools: ['copilot']
toolVersion: 'VS Code Copilot 最新版'
verifiedAt: 2026-08-12
publishedAt: 2026-08-12
tags: ['copilot', '上下文', '效率']
draft: true
---

## 操作

在 VS Code 的 Copilot Chat 输入框中使用 `#` 添加上下文：

- `#file`：搜索并添加某个文件；
- `#selection`：引用当前编辑器里选中的几行代码；
- `#codebase`（工作区上下文）：让 Copilot 在仓库范围检索相关代码。

## 注意事项

- 未引用文件时 Copilot 默认上下文有限，跨文件改动明确要求它读取哪些文件。
- 验证方式：VS Code 官方文档核对。
