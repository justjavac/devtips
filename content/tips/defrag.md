---
title: "defrag：碎片整理与 SSD 优化"
slug: defrag
summary: "defrag C: /A 分析碎片率，Windows 自动识别 SSD 走优化而非传统整理。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-27
publishedAt: 2026-10-27
tags: [windows, 磁盘, 性能]
draft: true
---

## 操作

```bat
defrag C: /A           :: 分析碎片率（不修改数据）
defrag C:              :: 执行优化/整理（需管理员）
```

## 注意事项

- SSD 不建议频繁传统碎片整理，Windows 会自动做 retrim/优化。
- 已实测：本机 defrag 命令可执行（帮助输出正常）。
