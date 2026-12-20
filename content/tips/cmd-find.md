---
title: "cmd：find，按字符串找行"
slug: cmd-find
summary: "find /I /N 按字符串过滤行并显示行号，管道过滤输出常用。"
category: terminal-shell
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-17
publishedAt: 2026-10-17
tags: [cmd, 入门, 搜索]
draft: true
---

## 操作

```bat
find /I "error" app.log       :: 忽略大小写搜含 error 的行
find /N "TODO" code.js        :: 显示行号
type log.txt | find "500"     :: 过滤命令输出
```

## 注意事项

- 搜索词必须带双引号；`find /V "text"` 是反向查找（不含该字符串的行）。
- 已实测：本机 find 过滤正常。
