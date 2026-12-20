---
title: "icacls：命令行查看和修改 NTFS 权限"
slug: icacls-permissions
summary: "icacls 文件看权限，/grant 授权 /deny 拒绝，脚本化权限管理。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-12-04
publishedAt: 2026-12-04
tags: [windows, 权限, 命令行]
draft: true
---

## 操作

```bat
icacls file.txt                            :: 查看当前权限
icacls file.txt /grant 用户名:F             :: 授予完全控制
icacls folder /grant administrators:F /T   :: 递归授权整个目录
```

权限缩写：F=完全控制、M=修改、R=读取、RX=读取和执行、W=写入。

## 注意事项

- `/T` 递归影响整个目录树，动手前先看清楚范围。
- 已实测：本机对临时文件查看与授权往返正常（已还原）。
