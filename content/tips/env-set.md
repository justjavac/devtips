---
title: "环境变量：set 命令，当前会话临时改"
slug: env-set
summary: "set 查看与临时设置当前终端环境变量，关窗即失效，调试最顺手。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-25
publishedAt: 2026-10-25
tags: [windows, 环境变量, 入门]
draft: true
---

## 操作

```bat
set                    :: 列出当前会话所有环境变量
set DEBUG=*            :: 当前会话临时设置
echo %DEBUG%           :: 查看值
```

## 注意事项

- `set` 只影响当前 cmd 会话；永久写用 `setx` 或 PowerShell `[Environment]::SetEnvironmentVariable`。
- 已实测：本机 set 设置与读取一致。
