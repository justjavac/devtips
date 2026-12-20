---
title: curl.exe：Windows 自带的 curl 真身
slug: curl-windows
summary: Windows 自带 curl.exe，测接口、下文件、跟重定向一条命令。
category: network-security
tools:
  - curl
toolVersion: curl 8.x
verifiedAt: 2026-09-22
publishedAt: 2026-09-22
tags:
  - 网络
  - curl
  - 效率
draft: true
---

## 操作

```bat
curl.exe https://example.com
curl.exe -L -o file.zip https://example.com/file.zip   :: 跟随重定向下载
curl.exe -I https://example.com                        :: 只看响应头
```

## 注意事项

- PowerShell 里 `curl` 是 `Invoke-WebRequest` 的别名，要加 `.exe` 才是原生 curl。
- 已实测：本机 curl.exe 正常返回 HTTP 状态。
