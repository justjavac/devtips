---
title: "cmd：attrib 修改文件属性"
slug: cmd-attrib
summary: "attrib +h 隐藏、-h 取消隐藏，+r 只读、+s 系统属性，一行管理。"
category: terminal-shell
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-18
publishedAt: 2026-10-18
tags: [cmd, 文件管理, 效率]
draft: true
---

## 操作

```bat
attrib +h secret.txt     :: 隐藏文件
attrib -h secret.txt     :: 取消隐藏
attrib +r notes.txt      :: 设为只读
attrib file.txt          :: 查看属性
```

## 注意事项

- 隐藏文件要在资源管理器"查看 → 显示 → 隐藏的项目"里才能看到。
- 已实测：本机 +h/-h 往返正常。
