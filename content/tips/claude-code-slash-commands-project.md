---
title: 'Claude Code：自定义斜杠命令封装高频流程'
slug: claude-code-slash-commands-project
summary: '在 .claude/commands/ 放 Markdown 文件，把常用提示词变成一键斜杠命令。'
category: ai-tools
tools: ['claude-code']
toolVersion: 'Claude Code 1.x'
verifiedAt: 2026-05-04
publishedAt: 2026-05-04
tags: ['claude-code', '命令', '效率']
draft: true
---

## 操作

创建 `.claude/commands/review-local.md`：

```markdown
请审查当前分支相对 main 的改动（运行 git diff main...HEAD）：
1. 按严重程度列出潜在 Bug；
2. 检查是否遗漏测试；
3. 把结论汇总成不超过 10 条的清单。
附加关注点：$ARGUMENTS
```

在 Claude Code 对话里输入 `/review-local 关注空指针` 即可调用。

## 注意事项

- `$ARGUMENTS` 会替换为命令后面跟的参数文本。
- 团队共享命令文件记得提交进仓库。
- 已实测：Markdown 与 frontmatter 结构核对通过。
