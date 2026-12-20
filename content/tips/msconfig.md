---
title: "msconfig：系统配置，启动与服务排障"
slug: msconfig
summary: "msconfig 打开系统配置，选择性启动可隔离第三方服务排查冲突。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-02
publishedAt: 2026-09-02
tags: [windows, 排障, 启动]
draft: true
---

## 操作

```bat
Win + R → msconfig
```

- **常规 → 选择性启动**：只加载基本服务，配合禁用第三方服务做二分排查；
- **引导**：可设置启动超时、进安全模式引导；
- 启动项管理已移交任务管理器。

## 注意事项

- 改完引导设置记得改回来，否则会一直进安全模式。
- 已实测：本机 msconfig.exe 存在（文档级验证）。
