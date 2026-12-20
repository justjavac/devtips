---
title: "shutdown 命令：定时关机、重启与取消"
slug: shutdown-command
summary: "shutdown /s /t 秒 定时关机，/r 重启，/a 取消，/f 强制关闭程序。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-30
publishedAt: 2026-10-30
tags: [windows, 关机, 命令行]
draft: true
---

## 操作

```bat
shutdown /s /t 3600       :: 1 小时后关机
shutdown /r /t 0          :: 立即重启
shutdown /a               :: 取消已计划的关机/重启
```

## 注意事项

- `/f` 强制关闭未响应程序（可能丢未保存数据），下载大文件睡前挂机用 `/s /t` 不加 /f 更稳。
- 文档级验证：`shutdown /?` 帮助输出正常，未实际执行关机。
