---
title: "Windows：记事本第一行写 .LOG，每次打开自动记时间"
slug: win-notepad-log
summary: "记事本文首输入大写 .LOG 保存，之后每次打开都在文末自动追加当前时间。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-15
publishedAt: 2026-11-15
tags: [windows, 记事本, 效率]
draft: true
---

## 操作

1. 打开记事本；
2. 在第一行最左端输入大写的 `.LOG`（必须全大写）；
3. 保存成 `日志.txt`，关闭；
4. 以后每次用记事本打开它，文件末尾都会自动多一行当前日期时间。

随手记工作日志、追踪"这个文件上次改动是什么时候"特别顺手——一个从 Windows 3.1 时代活到今天的隐藏功能。

## 注意事项

- `.LOG` 必须大写、独占第一行。
- 只有记事本打开时才会追加；其他编辑器不认这个约定。
- 需要格式化日志还是上正经方案：脚本重定向、Git 提交记录或笔记软件。
