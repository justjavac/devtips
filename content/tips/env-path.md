---
title: "环境变量：PATH 是什么，为什么命令找不到"
slug: env-path
summary: "PATH 是程序搜索路径，'不是内部或外部命令'先查目录在不在 PATH 里。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-25
publishedAt: 2026-10-25
tags: [windows, 环境变量, 入门]
draft: true
---

## 操作

```bat
echo %PATH%          :: 查看当前 PATH
where node           :: 查某个命令解析到哪个 exe
```

报"'xxx' 不是内部或外部命令，也不是可运行的程序" = PATH 里没有对应目录，或根本没装。

## 注意事项

- 修改 PATH 后要**新开终端**才生效。
- 已实测：本机 `where node` 与 echo PATH 正常。
