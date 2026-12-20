---
title: "netstat：常用参数组合速查"
slug: netstat-basics
summary: "netstat -an 看所有连接，-b 看进程名，-e 看网卡统计。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-29
publishedAt: 2026-10-29
tags: [网络, netstat, 排障]
draft: true
---

## 操作

| 参数 | 作用 |
| --- | --- |
| `netstat -an` | 所有连接与监听端口（数字形式） |
| `netstat -ano` | 加上进程 PID（查端口占用见本站另篇） |
| `netstat -b` | 显示占用连接的程序名（需管理员） |
| `netstat -e` | 网卡收发字节统计 |

## 注意事项

- 状态列：`LISTENING` 监听中、`ESTABLISHED` 已连接、`TIME_WAIT` 等待关闭（多属正常）。
- 已实测：本机 `netstat -an` 正常输出。
