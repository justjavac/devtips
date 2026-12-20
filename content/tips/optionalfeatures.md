---
title: "optionalfeatures：启用或关闭 Windows 功能"
slug: optionalfeatures
summary: "optionalfeatures 打开功能勾选框，沙盒、Hyper-V、NFS 都在这里开关。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-02
publishedAt: 2026-09-02
tags: [windows, 功能, 效率]
draft: true
---

## 操作

```bat
Win + R → optionalfeatures
```

- **Windows 沙盒**：一次性干净系统（本站另篇）；
- **Hyper-V**：跑虚拟机与 WSL2；
- **适用于 Linux 的 Windows 子系统**：WSL。

## 注意事项

- 勾选后通常需要重启生效。
- 已实测：本机 optionalfeatures.exe 存在（文档级验证）。
