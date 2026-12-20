---
title: 'GitHub Copilot：按路径细分的 instructions 文件'
slug: copilot-instructions-path-scoped
summary: '用 .github/instructions 目录配 applyTo，让前后端规则分开生效。'
category: ai-tools
tools: ['copilot']
toolVersion: 'VS Code Copilot 最新版'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['copilot', '规则', '上下文']
draft: true
---

## 操作

创建 `.github/instructions/frontend.instructions.md`：

```markdown
---
description: 前端 React 组件编码规范
applyTo: "**/*.{tsx,jsx}"
---

- 组件统一用函数组件，样式用 Tailwind 工具类
- 接口请求统一走 src/api 封装，不在组件里直接 fetch
```

放在 `.github/instructions/` 目录下，frontmatter 的 `applyTo` 决定作用于哪些文件。

## 注意事项

- 全局通用规则仍写在 `.github/copilot-instructions.md`，路径专属规则放这里。
- 验证方式：VS Code 官方自定义指令说明核对。
