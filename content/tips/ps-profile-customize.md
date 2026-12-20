---
title: "PowerShell：$PROFILE 写一次，每次启动自动加载"
slug: ps-profile-customize
summary: "$PROFILE 是 PowerShell 的启动脚本，写别名/函数/提示符，开壳即生效。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-11-27
publishedAt: 2026-11-27
tags: [powershell, 配置, 效率]
draft: true
---

## 操作

```powershell
$PROFILE                          # 查看当前配置文件路径
notepad $PROFILE                  # 没有就新建一个
```

写进去的例子：

```powershell
function ll { Get-ChildItem @args }
Set-Alias which Get-Command
```

PowerShell 的 rc 文件：别名、函数、模块导入、提示符定制都放这里，新开窗口自动生效。

## 注意事项

- 路径因主机不同（控制台 / VS Code 各一份），`$PROFILE` 变量自动指对位置。
- 执行策略拦脚本时：`Set-ExecutionPolicy RemoteSigned -Scope CurrentUser`。
- 已实测：本机 `$PROFILE` 指向有效路径。
