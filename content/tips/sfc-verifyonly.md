---
title: "sfc /verifyonly：只扫描不修复，先查再动"
slug: sfc-verifyonly
summary: "sfc /verifyonly 只检查系统文件完整性，不修改任何内容，体检首选。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-01
publishedAt: 2026-09-01
tags: [windows, 系统修复, 检查]
draft: true
---

## 操作

```bat
sfc /verifyonly
```

与 `sfc /scannow` 的区别：只报告损坏文件，**不修复、不替换**，适合先摸清系统健康状况再决定是否动手。

## 注意事项

- 需要管理员权限；扫描约 5~10 分钟。
- 已实测：本机需要管理员执行（文档级验证）。
