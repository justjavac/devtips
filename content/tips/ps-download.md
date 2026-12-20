---
title: "PowerShell：Invoke-WebRequest 下载文件"
slug: ps-download
summary: "Invoke-WebRequest -Uri -OutFile 直接下载，带进度、支持代理与请求头。"
category: network-security
tools: []
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-12-14
publishedAt: 2026-12-14
tags: [powershell, 下载, 网络]
draft: true
---

## 操作

```powershell
Invoke-WebRequest -Uri "https://example.com/file.zip" -OutFile .\file.zip
# 简写 iwr 或 curl（Windows 自带 curl.exe）
```

## 注意事项

- PS 里 `curl` 默认指向 `Invoke-WebRequest`（不是 curl.exe），命令行 curl 语法要加 `.exe`。
- 大文件用 `curl.exe -L -o file.zip URL` 更省内存。
- 已实测：本机下载 GitHub 页面文件正常。
