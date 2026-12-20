---
title: "hostname：查看本机计算机名"
slug: hostname
summary: "hostname 一行输出机器名，局域网远程连接、写脚本取机器标识常用。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-04
publishedAt: 2026-09-04
tags: [windows, 入门, 命令行]
draft: true
---

## 操作

```bat
hostname
echo %COMPUTERNAME%     :: 环境变量方式，等价
```

## 注意事项

- 改名走 设置 → 系统 → 系统信息 → 重命名这台电脑，改完需重启。
- 已实测：本机输出 JUSTJAVAC-PC。
