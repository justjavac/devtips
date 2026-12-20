---
title: "PowerShell：Get-Random 随机抽样与临时口令"
slug: ps-random
summary: "Get-Random 随机数、随机抽数组元素、生成临时密码，测试数据不求人。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-09-10
publishedAt: 2026-09-10
tags: [powershell, 实战, 随机]
draft: true
---

## 操作

```powershell
Get-Random -Minimum 1 -Maximum 101          # 1~100 整数
Get-Random -InputObject (Get-ChildItem) -Count 3   # 随机抽 3 个文件
-join ((48..57)+(65..90)+(97..122) | Get-Random -Count 12 | ForEach-Object {[char]$_})
```

## 注意事项

- 随机口令仅供临时测试，正式密码用密码管理器生成。
- 已实测：本机各抽样输出正常。
