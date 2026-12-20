---
title: "PowerShell：Compress-Archive / Expand-Archive 压缩解压"
slug: ps-zip
summary: "Compress-Archive 打包 zip、Expand-Archive 解压，不用装压缩软件。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-12-14
publishedAt: 2026-12-14
tags: [powershell, 压缩, 文件管理]
draft: true
---

## 操作

```powershell
Compress-Archive -Path .\docs -DestinationPath .\backup.zip -Force
Expand-Archive -Path .\backup.zip -DestinationPath .\out -Force
```

## 注意事项

- 目标 zip 已存在时加 `-Force` 覆盖，不加会报错。
- 只支持 zip 格式；.7z/.tar.gz 请用 tar（系统自带 `tar` 命令）。
- 已实测：本机压缩→解压往返，文件内容一致。
