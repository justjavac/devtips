---
title: "cmd：prompt、echo、cls，窗口个性化"
slug: cmd-prompt-echo
summary: "prompt 自定义命令提示符，echo off 关批处理回显，cls 清屏。"
category: terminal-shell
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-15
publishedAt: 2026-10-15
tags: [cmd, 入门, 效率]
draft: true
---

## 操作

```bat
prompt $P$G           :: 提示符显示完整路径 + >
echo off              :: 批处理里关闭命令回显
cls                   :: 清屏
echo.                 :: 输出空行
```

## 注意事项

- 常用 prompt 变量：`$P` 当前盘符路径、`$G` >、`$T` 时间、`$D` 日期。
- 已实测：本机 prompt/echo/cls 均正常执行。
