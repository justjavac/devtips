---
title: "powercfg 进阶：睡眠状态与设备唤醒"
slug: powercfg-basics
summary: "powercfg /a 查支持的睡眠模式，/devicequery wake_armed 看谁能唤醒电脑。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-30
publishedAt: 2026-10-30
tags: [windows, 电源, 排障]
draft: true
---

## 操作

```bat
powercfg /a                              :: 查看支持的睡眠/休眠模式
powercfg /devicequery wake_armed         :: 哪些设备能唤醒电脑
powercfg /waketimers                     :: 查看定时唤醒任务
```

## 注意事项

- 笔记本合盖发热耗电，先查是不是设备在睡眠中反复唤醒。
- 已实测：本机 `powercfg /a` 正常输出睡眠模式。
