---
title: "ssh-agent：托管私钥，不用每次输密码"
slug: ssh-agent-windows
summary: "启动 ssh-agent 服务并 ssh-add 密钥，推送代码不再反复输私钥口令。"
category: network-security
tools: []
toolVersion: "OpenSSH 9.x"
verifiedAt: 2026-12-17
publishedAt: 2026-12-17
tags: [ssh, 安全, 效率]
draft: true
---

## 操作

```powershell
Get-Service ssh-agent | Set-Service -StartupType Automatic
Start-Service ssh-agent
ssh-add $env:USERPROFILE\.ssh\id_ed25519
```

## 注意事项

- 需要管理员权限设置自动启动；重启后密钥仍在缓存里。
- 已实测：本机 ssh-agent 服务可查询，ssh-add 帮助正常（文档级验证）。
