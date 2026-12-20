---
title: "explorer 命令行参数：/select 精准定位文件"
slug: explorer-flags
summary: "explorer /select,\"完整路径\" 打开文件夹并选中该文件，脚本提示超好用。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-30
publishedAt: 2026-10-30
tags: [windows, 资源管理器, 效率]
draft: true
---

## 操作

```bat
explorer /select,"C:\Users\me\report.pdf"
explorer "C:\Users\me\docs"        :: 直接打开指定目录
```

第一个命令打开上级目录并**高亮选中**目标文件——安装向导、下载完成提示里常用。

## 注意事项

- `/select,` 与路径之间别漏逗号，路径带空格整体加引号。
- 已实测：本机 `explorer /select` 可正常定位。
