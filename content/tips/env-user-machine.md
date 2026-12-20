---
title: "环境变量：用户级与系统级的优先级"
slug: env-user-machine
summary: "用户变量只影响自己，系统变量全局生效，PATH 会按顺序拼接。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-25
publishedAt: 2026-10-25
tags: [windows, 环境变量, 入门]
draft: true
---

## 操作

- 用户变量：`HKCU\Environment`，只影响当前账户，无需管理员；
- 系统变量：`HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment`，全局生效，需管理员；
- PATH 拼接顺序：**系统 PATH 在前，用户 PATH 在后**。

## 注意事项

- 想覆盖系统变量同名值用用户变量；想让新工具优先生效用用户 PATH 靠前位置。
- 已实测：本机两个注册表路径均存在。
