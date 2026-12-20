---
title: "sc query：命令行查看 Windows 服务状态"
slug: sc-query-services
summary: "sc query 服务名看状态与依赖，state= all 列出全部服务，注意等号后有空格。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-25
publishedAt: 2026-11-25
tags: [windows, 服务, 命令行]
draft: true
---

## 操作

```bat
sc query wuauserv              :: 看 Windows Update 服务状态
sc query state= all            :: 列出所有服务（含已停止的）
sc queryex type= service       :: 带 PID 的服务列表
```

注意 sc 的老脾气：参数等号后**必须有空格**（`state= all`），写 `state=all` 会报错。

## 注意事项

- 服务名（wuauserv）≠ 显示名（Windows Update），用显示名要加引号：`sc query "Windows Update"`。
- `sc stop/start 服务名` 控制服务需要管理员权限。
- 已实测：本机 `sc query wuauserv` 正常返回服务状态。
