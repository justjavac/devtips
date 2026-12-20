---
title: "reg：命令行查询与导出注册表"
slug: reg-cli
summary: "reg query 查键值，reg export 备份成 .reg，改配置前留个底。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-31
publishedAt: 2026-10-31
tags: [windows, 注册表, 效率]
draft: true
---

## 操作

```bat
reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced" /v HideFileExt
reg export "HKCU\Software\MyApp" backup.reg /y
reg import backup.reg
```

## 注意事项

- 改注册表前先 export 备份，出问题双击 .reg 即可还原。
- 已实测：本机 reg query 正常返回键值。
