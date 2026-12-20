---
title: "Windows：Shift + 右键，解锁'复制为路径'隐藏菜单"
slug: win-shift-right-click-menu
summary: "Shift+右键文件/文件夹，多出'复制为路径'和'在此处打开命令窗口'。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-15
publishedAt: 2026-11-15
tags: [windows, 终端, 右键菜单]
draft: true
---

## 操作

按住 `Shift` 再点右键，资源管理器的右键菜单会多出平时隐藏的项：

| 右键对象 | 隐藏项 | 用途 |
| --- | --- | --- |
| 文件 | 复制为路径 | 一键拿到带引号的完整路径，直接贴进终端或编辑器 |
| 文件夹 / 空白处 | 在此处打开命令窗口（或 PowerShell 窗口） | 以当前目录为工作目录开终端，不用再 `cd` 一长串 |

对开发者最值钱的就是这两个：贴路径不手敲、开终端不导航。

## 注意事项

- Windows 11 的默认右键是精简菜单：先按 `Shift + F10`（或点"显示更多选项"）出完整经典菜单，再叠 Shift 才能看到全部隐藏项；22H2 之后"复制为路径"已经进了默认菜单。
- "在此处打开命令窗口"具体显示 cmd 还是 PowerShell，由系统版本决定。
- 彩蛋：Shift + 右键任务栏图标，多窗口应用会多出"全部关闭 / 全部最小化"。
