---
title: "driverquery：列出系统全部驱动"
slug: driverquery
summary: "driverquery -fo list 详细模式列出驱动名称、模块、日期，排查驱动冲突。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-12-15
publishedAt: 2026-12-15
tags: [windows, 驱动, 排障]
draft: true
---

## 操作

```bat
driverquery
driverquery -fo list | more
driverquery /si          :: 只显示签名驱动
```

## 注意事项

- 蓝屏排查先看新装的第三方驱动，配合 [dxdiag](/tips/msinfo32-dxdiag/) 的显卡驱动版本。
- 已实测：本机 driverquery 正常输出驱动列表。
