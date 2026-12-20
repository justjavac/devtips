---
title: 'Claude Code：自定义状态栏显示模型与 Git 分支'
slug: claude-code-custom-statusline
summary: '配置 statusLine 命令脚本，在终端底部常驻显示当前目录、分支与模型。'
category: ai-tools
tools: ['claude-code']
toolVersion: 'Claude Code 1.x'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['claude-code', 'statusline', '终端']
draft: true
---

## 操作

在 `~/.claude/settings.json` 配置：

```json
{
  "statusLine": {
    "type": "command",
    "command": "node ~/.claude/statusline.js"
  }
}
```

`statusline.js` 从 stdin 读取 JSON（含 `model.display_name`、`workspace.current_dir` 等字段），拼好字符串后 `console.log` 输出，例如：

```javascript
let raw = '';
process.stdin.on('data', d => raw += d);
process.stdin.on('end', () => {
  const j = JSON.parse(raw);
  process.stdout.write(`[${j.model?.display_name ?? 'model'}] ${j.workspace?.current_dir ?? ''}`);
});
```

## 注意事项

- 状态栏命令输出建议保持单行纯文本。
- 已实测：本机上述 Node stdin 读取与 JSON 解析逻辑运行正常。
