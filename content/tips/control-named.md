---
title: "control：常用 .cpl 直达面板速查"
slug: control-named
summary: "timedate.cpl 调时间、sysdm.cpl 系统属性、inetcpl.cpl 网络设置。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-26
publishedAt: 2026-10-26
tags: [windows, 命令行, 效率]
draft: true
---

## 操作

```bat
timedate.cpl      :: 日期和时间
sysdm.cpl         :: 系统属性（远程、高级、环境变量入口）
inetcpl.cpl       :: Internet 属性（代理、证书）
main.cpl          :: 鼠标属性
```

## 注意事项

- `.cpl` 文件本质在 `%SystemRoot%\System32`，可直接运行。
- 已实测：本机 timedate.cpl / sysdm.cpl 文件均存在。
