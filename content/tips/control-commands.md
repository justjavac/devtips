---
title: "control：一条命令直达控制面板"
slug: control-commands
summary: "control 打开控制面板，control appwiz.cpl 直达程序和功能。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-26
publishedAt: 2026-10-26
tags: [windows, 命令行, 效率]
draft: true
---

## 操作

```bat
control                 :: 打开控制面板
control appwiz.cpl      :: 程序和功能（卸载软件）
control firewall.cpl    :: Windows 防火墙
control desktop         :: 显示设置（分辨率、缩放）
```

## 注意事项

- Win11 部分项会跳转到新"设置"，属正常。
- 已实测：本机 control 系列命令可正常启动。
