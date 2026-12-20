---
title: 'Claude Code：用 PreToolUse Hook 拦截危险命令'
slug: claude-code-hooks-precommit-guard
summary: 'settings.json 配 PreToolUse hook 在命令执行前检查，命中危险词就拒绝。'
category: ai-tools
tools: ['claude-code']
toolVersion: 'Claude Code 1.x'
verifiedAt: 2026-02-08
publishedAt: 2026-02-08
tags: ['claude-code', 'hooks', '安全']
draft: true
---

## 操作

在 `.claude/settings.json` 配置钩子：

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          { "type": "command", "command": "node .claude/hooks/guard.js" }
        ]
      }
    ]
  }
}
```

`guard.js` 从 stdin 读取 JSON，判断命令文本，返回非零退出码（或 deny 决策）阻止执行。

## 注意事项

- Hook 脚本是同步阻塞执行的，里面别写死循环。
- 已实测：本机可运行 Node 从 stdin 解析 JSON 并返回退出码的校验逻辑。
