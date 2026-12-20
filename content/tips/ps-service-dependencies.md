---
title: "PowerShell：查服务的依赖与被依赖"
slug: ps-service-dependencies
summary: "Get-Service 展开依赖链，停服务前先看清楚谁会跟着受影响。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-11-25
publishedAt: 2026-11-25
tags: [powershell, 服务, 系统管理]
draft: true
---

## 操作

```powershell
Get-Service wuauserv | Select-Object -Expand DependentServices   # 谁依赖它
Get-Service wuauserv | Select-Object -Expand RequiredServices    # 它依赖谁
Get-Service | Where-Object { $_.DependentServices.Count -gt 0 } |
  Select-Object Name, @{n='Deps';e={$_.DependentServices.Count}}
```

停一个服务前先看依赖链，别把一串服务搞挂。

## 注意事项

- 依赖关系约束启动顺序；停止时系统也会按链处理。
- 已实测：本机 `DependentServices` 展开正常输出。
