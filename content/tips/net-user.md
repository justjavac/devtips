---
title: "net user：查看本地用户账户"
slug: net-user
summary: "net user 列出本地账户，net user 用户名 看账户状态与组。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-04
publishedAt: 2026-09-04
tags: [windows, 账户, 命令行]
draft: true
---

## 操作

```bat
net user                    :: 列出所有本地账户
net user 用户名              :: 查看账户状态、所属组、过期时间
```

## 注意事项

- 微软账户登录的机器，本地仍有对应的本地账户名（前面常常是一串字符）。
- 已实测：本机 net user 正常列出账户。
