---
title: "Windows Terminal：wt 命令行开窗口分屏"
slug: wt-command-line
summary: "wt 命令直接开终端窗口：分屏、多标签、指定目录一行搞定。"
category: dev-basics
tools: []
toolVersion: "Windows Terminal 1.x"
verifiedAt: 2026-11-27
publishedAt: 2026-11-27
tags: [windows, 终端, 效率]
draft: true
---

## 操作

```bat
wt -d D:\Code\devtips                     :: 在指定目录开新窗口
wt split-pane -V -d D:\Code               :: 垂直分屏
wt new-tab -d D:\Code ; split-pane -H     :: 新标签再左右分屏
```

`wt` 是 Windows Terminal 的命令行入口，写进脚本或快捷方式，一键摆出工作布局。

## 注意事项

- Windows 11 自带；Windows 10 从商店安装。
- 多个动作用 `;` 串联。
- 已实测：本机 `wt` 已安装，`wt -d` 正常启动新窗口。
