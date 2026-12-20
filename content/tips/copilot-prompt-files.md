---
title: 'GitHub Copilot：用 .prompt.md 沉淀可复用提示词'
slug: copilot-prompt-files
summary: 'VS Code 里写 .prompt.md 提示词文件，聊天框斜杠一键调用团队模板。'
category: ai-tools
tools: ['copilot']
toolVersion: 'VS Code Copilot 最新版'
verifiedAt: 2026-05-12
publishedAt: 2026-05-12
tags: ['copilot', 'prompt', '效率']
draft: true
---

## 操作

在 `.github/prompts/unit-test.prompt.md` 写入：

```markdown
---
description: 为选中代码生成单元测试
---

请为当前选中的代码编写单元测试：
- 使用项目已有的测试框架（先看 package.json 确认）
- 覆盖正常路径、边界值和异常路径
- 不修改被测代码，只新增或修改测试文件
```

在 Copilot Chat 里输入 `/unit-test` 即可执行。

## 注意事项

- 提示词文件支持 `mode`、`tools` 等 frontmatter，以你所用 VS Code 版本说明为准。
- 验证方式：官方提示词文件规范核对。
