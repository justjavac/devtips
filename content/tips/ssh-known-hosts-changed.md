---
title: 'SSH 报 REMOTE HOST IDENTIFICATION HAS CHANGED 怎么办'
slug: ssh-known-hosts-changed
summary: '重装服务器或重装 VPS 后指纹变化连不上，正确清理旧主机记录的方法。'
category: network-security
tools: []
toolVersion: 'OpenSSH 9.x'
verifiedAt: 2026-07-27
publishedAt: 2026-07-27
tags: ['ssh', '安全', '排障']
draft: true
---

## 操作

1. **先确认原因**：是不是服务器刚重装、更换过主机或换到了新 VPS？如果没有人动过服务器却报这个错，警惕中间人劫持；
2. 确认无误后清理旧指纹记录：

```bash
ssh-keygen -R 192.168.1.100
```

3. 重新连接并核对新指纹。

## 注意事项

- **不要用** `StrictHostKeyChecking=no` 全局忽略所有主机校验——等于放弃防中间人保护。
- 已实测：本机 `ssh-keygen -R` 帮助参数正常。
