---
title: 'Claude Code：settings.json 精细配置权限白名单'
slug: claude-code-settings-permissions
summary: '用 permissions.allow 放行常用只读命令，减少反复点确认弹窗。'
category: ai-tools
tools: ['claude-code']
toolVersion: 'Claude Code 1.x'
verifiedAt: 2026-03-09
publishedAt: 2026-03-09
tags: ['claude-code', '权限', '配置']
draft: true
---

## 操作

在项目 `.claude/settings.json` 配置：

```json
{
  "permissions": {
    "allow": [
      "Bash(pnpm build:*)",
      "Bash(node --test:*)",
      "Bash(git status:*)",
      "Bash(git diff:*)",
      "Read(**)"
    ],
    "deny": [
      "Bash(rm -rf:*)",
      "Read(.env)"
    ]
  }
}
```

## 注意事项

- `deny` 优先级高于 `allow`，把 `.env` 等敏感文件加进 `deny` 是防泄密好习惯。
- 已实测：JSON 结构语法用 JSON.parse 验证通过。
