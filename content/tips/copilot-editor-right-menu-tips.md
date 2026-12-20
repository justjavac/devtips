---
title: 'GitHub Copilot：IDE 里的"重命名/解释"右键菜单妙用'
slug: copilot-editor-right-menu-tips
summary: '选中代码右键 Copilot 菜单，解释/修复/生成文档注释一步到位。'
category: ai-tools
tools: ['copilot']
toolVersion: 'VS Code Copilot'
verifiedAt: 2025-12-21
publishedAt: 2025-12-21
tags: ['copilot', '编辑器', '效率']
draft: true
---

## 操作

在编辑器里选中一段代码右键：

- **Explain**：让 Copilot 在侧边解释这段代码在做什么；
- **Fix**：给一段报错建议与修复代码（展示 diff 供确认）；
- **Generate Docs**：给函数补 JSDoc / Docstring 注释；
- **Inline Chat（快捷键 `Ctrl+I` 或 `Alt+I` 视版本）**：就地输入修改要求直接改选中行。

## 注意事项

- Inline Chat 的好处是"所见即所得地改选中的这几行"，不会跑偏到别的文件。
- 验证方式：VS Code Copilot 官方右键菜单功能核对。
