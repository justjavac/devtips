---
title: "DISM 分析组件存储，WinSxS 能不能清一看便知"
slug: dism-component-store
summary: "DISM /AnalyzeComponentStore 分析 WinSxS 占用，给出是否建议清理的结论。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-26
publishedAt: 2026-11-26
tags: [windows, dism, 磁盘清理]
draft: true
---

## 操作

```bat
DISM /Online /Cleanup-Image /AnalyzeComponentStore
DISM /Online /Cleanup-Image /StartComponentCleanup
```

第一行分析组件存储（WinSxS）的实际占用并给出"是否建议清理"的结论；第二行执行安全清理。Windows 更新留下的旧组件是 C 盘膨胀大户。

## 注意事项

- 两条命令都需要**管理员权限**；分析本身只读无副作用。
- `StartComponentCleanup` 清理后旧更新无法卸载（一般无碍）。
- 千万别手动删 WinSxS 里的文件，必须通过 DISM。
- 文档级验证：命令语法经微软文档核对（本机未以管理员执行）。
