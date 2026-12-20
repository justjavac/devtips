---
title: "whoami：当前用户与权限信息"
slug: whoami
summary: "whoami /groups 查所属用户组，/priv 查特权，脚本里判断权限用。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-04
publishedAt: 2026-09-04
tags: [windows, 权限, 命令行]
draft: true
---

## 操作

```bat
whoami                  :: 输出 计算机名\用户名
whoami /groups          :: 所属用户组
whoami /priv            :: 当前进程特权
```

## 注意事项

- 权限不足提示时，先 `whoami /groups` 看是不是管理员组成员。
- 已实测：本机 whoami 正常输出当前身份。
