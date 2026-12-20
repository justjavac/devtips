---
title: "cmd：type 与 more，快速看文件内容"
slug: cmd-type-more
summary: "type 直接打印文件内容，more 分页查看长文件，不用开编辑器。"
category: terminal-shell
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-17
publishedAt: 2026-10-17
tags: [cmd, 入门, 文件管理]
draft: true
---

## 操作

```bat
type notes.txt          :: 整份打印到终端
more notes.txt          :: 分页查看，空格翻页
```

## 注意事项

- type 按系统默认编码解析，UTF-8 无 BOM 文件中文可能乱码（用 PowerShell `Get-Content -Encoding UTF8`）。
- 已实测：本机 type 与 more 输出正常。
