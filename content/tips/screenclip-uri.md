---
title: "ms-screenclip: 一行命令唤起系统截图"
slug: screenclip-uri
summary: "explorer ms-screenclip: 直接唤起系统截图框选，不用记 Win+Shift+S。"
category: dev-basics
tools: []
toolVersion: "Windows 10 1809+ / 11"
verifiedAt: 2026-11-28
publishedAt: 2026-11-28
tags: [windows, 截图, 效率]
draft: true
---

## 操作

```bat
explorer.exe ms-screenclip:
```

URI 协议直达系统截图（等同 `Win + Shift + S`），写进快捷方式、脚本或宏键盘，一键框选截图，截完自动进剪贴板。

## 注意事项

- 需要 Windows 10 1809+。
- 想直接存文件而不只是进剪贴板，用 `Win + PrtSc`（本站另篇）。
- 已实测：本机执行后系统截图界面正常唤起。
