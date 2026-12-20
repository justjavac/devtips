---
title: "perfmon：性能监视器，曲线与计数器"
slug: perfmon-basics
summary: "perfmon 实时画 CPU/内存曲线，还能自定义计数器与数据收集器集。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-26
publishedAt: 2026-10-26
tags: [windows, 性能, 监控]
draft: true
---

## 操作

```bat
Win + R → perfmon
```

打开"性能监视器"可看实时曲线；左侧"数据收集器集 → 用户定义"可建日志，按秒自动记录性能数据到文件，跑压测时用来复盘。

## 注意事项

- 比任务管理器信息量大得多，命令行采样可用 `Get-Counter`（本站另篇）。
- 已实测：本机 perfmon.msc 文件存在。
