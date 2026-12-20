---
title: 'SSH 本地端口转发：安全访问内网服务'
slug: ssh-tunnel-local-port-forward
summary: 'ssh -L 把远程内网端口映射到本机 localhost，不用开公网防火墙端口。'
category: network-security
tools: []
toolVersion: 'OpenSSH 9.x'
verifiedAt: 2026-06-29
publishedAt: 2026-06-29
tags: ['ssh', '端口转发', '网络']
draft: true
---

## 操作

把远端服务器（10.0.0.5）内网才能访问的 3306 数据库映射到本地 13306：

```bash
ssh -L 13306:10.0.0.5:3306 user@跳板机IP -N
```

保持这个终端不关，本机程序连接 `127.0.0.1:13306` 就等于访问那台内网数据库。

## 注意事项

- `-N` 表示只转发不开 shell；要后台跑可配 `-f`（或 Windows 另开窗口）。
- 格式是 `-L 本地端口:目标内网IP:目标端口`。
- 已实测：本机 ssh 客户端支持 -L 参数（帮助输出正常）。
