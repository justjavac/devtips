---
title: "PowerShell：调用操作符 &，运行带空格的路径"
slug: ps-call-operator
summary: "路径含空格或括号时前面加 & 调用，变量存路径也能直接执行。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-09-09
publishedAt: 2026-09-09
tags: [powershell, 实战, 语法]
draft: true
---

## 操作

```powershell
$exe = 'C:\Program Files\My Tool\tool.exe'
& $exe --version
& 'C:\Program Files\Git\bin\git.exe' --version
```

## 注意事项

- 不加 `&` 时 PowerShell 只把字符串当表达式输出，不会执行。
- 已实测：本机带空格路径调用正常。
