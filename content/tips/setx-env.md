---
title: "setx 写环境变量，小心 1024 字符截断坑"
slug: setx-env
summary: "setx 永久写用户/系统环境变量，新窗口生效；超长值会被截断要小心。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-29
publishedAt: 2026-11-29
tags: [windows, 环境变量, 开发环境]
draft: true
---

## 操作

```bat
setx MY_VAR "hello"              :: 写用户变量（新窗口生效）
setx MY_VAR "hello" /M           :: 写系统变量（需管理员）
```

## 注意事项

- **大坑**：`setx PATH "%PATH%;D:\tools"` 有 1024 字符截断风险——PATH 很长时改用"系统属性 → 环境变量"GUI，或 PowerShell 的 `[Environment]::SetEnvironmentVariable()` 更稳。
- 已打开的程序读的是旧环境，改完**新开窗口**才生效。
- 已实测：本机 setx 写入后从注册表读回，值一致。
