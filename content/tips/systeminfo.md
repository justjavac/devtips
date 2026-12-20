---
title: "systeminfo：一屏看全机器配置"
slug: systeminfo
summary: "systeminfo 输出主机名、系统版本、补丁、内存、网卡全量信息，排障先跑它。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-12-05
publishedAt: 2026-12-05
tags: [windows, 系统信息, 排障]
draft: true
---

## 操作

```bat
systeminfo
systeminfo | findstr /C:"OS Name" /C:"Total Physical Memory" /C:"Install Date"
```

机器配置、系统版本、安装日期、补丁列表、网卡 IP——一条命令全出来。远程帮人看机器，先要这个输出。

## 注意事项

- 完整输出很长（补丁列表占大头），用 findstr 过滤关键行。
- 已实测：本机 `systeminfo` 正常输出完整信息。
