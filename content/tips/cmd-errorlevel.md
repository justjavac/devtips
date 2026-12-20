---
title: "批处理：errorlevel 判断上一步成败"
slug: cmd-errorlevel
summary: "上条命令成败看 errorlevel，&& 成功才执行、|| 失败才执行更简洁。"
category: terminal-shell
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-20
publishedAt: 2026-11-20
tags: [cmd, 批处理, 脚本]
draft: true
---

## 操作

```bat
ping -n 1 127.0.0.1 > %TEMP%\ping.log && echo 通了 || echo 不通
if errorlevel 1 (echo 失败) else (echo 成功)
if %errorlevel%==0 echo 成功
```

`&&` 只在上一步成功（errorlevel 0）时执行，`||` 只在失败时执行——大多数场合比写 `if` 更短。

## 注意事项

- `if errorlevel 1` 的含义是"**≥1**"，不是"==1"；想判等用 `if %errorlevel%==0`。
- 管道会吞掉左边命令的 errorlevel，别在管道后直接判断。
- 已实测：`&&` / `||` 与 errorlevel 分支均按预期执行。
