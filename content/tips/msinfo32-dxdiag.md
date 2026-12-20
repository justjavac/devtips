---
title: "msinfo32 与 dxdiag：图形化系统信息直达"
slug: msinfo32-dxdiag
summary: "msinfo32 看硬件与驱动全景，dxdiag 查显卡/DirectX，Win+R 直达。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-12-05
publishedAt: 2026-12-05
tags: [windows, 系统信息, 显卡]
draft: true
---

## 操作

```bat
Win + R → msinfo32     :: 系统信息（硬件、驱动、服务、启动项全景）
Win + R → dxdiag       :: DirectX 诊断（显卡、声卡、显存）
```

## 注意事项

- dxdiag 的"显示"页能看显存与驱动版本，截图发给客服/论坛排查很好用。
- 已实测：本机 `%SystemRoot%\System32\msinfo32.exe` 与 `dxdiag.exe` 均存在。
