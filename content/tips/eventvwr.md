---
title: "eventvwr：事件查看器，蓝屏与应用崩溃记录"
slug: eventvwr
summary: "eventvwr 打开事件查看器，应用程序/系统日志查崩溃根因。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-03
publishedAt: 2026-09-03
tags: [windows, 排障, 日志]
draft: true
---

## 操作

```bat
Win + R → eventvwr.msc
```

- **Windows 日志 → 应用程序**：查软件崩溃、.NET 异常；
- **Windows 日志 → 系统**：查驱动报错、意外关机（事件 ID 41 = 非正常断电）。

## 注意事项

- 日志量大，右侧"筛选当前日志"按事件 ID 过滤最快。
- 已实测：本机 eventvwr.msc 文件存在（文档级验证）。
