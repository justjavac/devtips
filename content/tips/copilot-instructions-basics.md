---
title: 'GitHub Copilot：自定义 instructions 统一生成风格'
slug: copilot-instructions-basics
summary: '添加 .github/copilot-instructions.md，Copilot 对话与补全自动遵循团队约定。'
category: ai-tools
tools: ['copilot']
toolVersion: 'Copilot 1.x'
verifiedAt: 2026-01-18
publishedAt: 2026-01-18
tags: ['copilot', '规则', 'AI编程']
draft: true
---

## 操作

在仓库根目录创建 `.github/copilot-instructions.md`：

```markdown
# 项目指引
- 语言：中文回复，代码标识符用英文
- 框架：React 函数组件，不引入新的 UI 库
- 每个导出函数必须写单元测试（Vitest）
- 修改文件前先说明要改哪些文件
```

## 注意事项

- instructions 要短而具体，几百字以内效果最好。
- 仓库自定义指令需要在 VS Code 的 Copilot 设置里确认已启用。
- 验证方式：官方自定义指令文件路径与机制核对。
