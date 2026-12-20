---
title: py 启动器：Windows 上管理多个 Python 版本
slug: py-launcher
summary: py -3.12 / py -3.13 指定版本运行，py -0 列出已装版本，多版本共存不打架。
category: dev-basics
tools:
  - python
toolVersion: Python 3.13
verifiedAt: 2026-11-29
publishedAt: 2026-11-29
tags:
  - python
  - 开发环境
  - 效率
draft: true
---

## 操作

```bat
py -0                        :: 列出所有已安装 Python 版本
py -3.13 script.py           :: 指定 3.13 运行
py -m pip install requests   :: 给默认版本装包
```

Python 官方 Windows 安装器自带的启动器，多版本共存时按版本号精确调用。

## 注意事项

- `python` 命令可能被 Microsoft Store 的"假 python"占位（跳转商店），用 `py` 更可靠。
- 已实测：本机 `py -0` 列出 3.13（默认）与 3.12.14 两个版本，`py -3.13 --version` 正常输出。
