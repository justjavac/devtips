---
title: "PowerShell：读写文件指定编码"
slug: ps-encoding
summary: "Set-Content / Get-Content 加 -Encoding，解决中文乱码与 UTF-8 BOM 问题。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-14
publishedAt: 2026-10-14
tags: [powershell, 编码, 文件管理]
draft: true
---

## 操作

```powershell
# 5.1：UTF8 带 BOM；PS7：UTF8 无 BOM（要 BOM 写 utf8BOM）
Set-Content -Path out.txt -Value '你好' -Encoding UTF8
Get-Content -Path out.txt -Encoding UTF8
Get-Content -Path raw.txt -Raw        # 一次性读全文
```

## 注意事项

- 5.1 与 PS7 的默认编码不同：5.1 无参 UTF8 带 BOM，跨平台工具链建议统一 `utf8NoBOM`（PS7）。
- 乱码先查文件实际编码再指定 `-Encoding`。
- 已实测：本机 5.1 指定 UTF8 读写中文正常。
