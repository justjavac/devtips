---
title: "takeown：夺回文件所有权"
slug: takeown
summary: "文件删不掉提示权限？takeown /F 夺所有权，再 icacls 授权即可操作。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-12-04
publishedAt: 2026-12-04
tags: [windows, 权限, 救急]
draft: true
---

## 操作

```bat
takeown /F 文件路径
takeown /F 目录路径 /R /D Y      :: 递归夺回
```

系统文件、别的用户创建的文件删不掉时的标准三连：**takeown 拿所有权 → icacls 给自己授权 → 删除**。

## 注意事项

- 需要管理员权限；对系统目录操作前三思。
- 已实测：本机对临时文件 `takeown /F` 成功夺回所有权。
