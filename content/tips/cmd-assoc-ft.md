---
title: "cmd：assoc 与 ftype，查文件类型关联"
slug: cmd-assoc-ft
summary: "assoc 看扩展名对应类型，ftype 看类型绑定的程序，排查双击打不开。"
category: terminal-shell
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-18
publishedAt: 2026-10-18
tags: [cmd, 入门, 文件关联]
draft: true
---

## 操作

```bat
assoc .txt                :: .txt 对应 txtfile
ftype txtfile             :: txtfile 默认打开方式
ftype | findstr /I "code" :: 过滤关联程序
```

## 注意事项

- 改关联建议用设置 → 默认应用，assoc/ftype 更适合查询与脚本诊断。
- 已实测：本机 assoc .txt 正常返回类型。
