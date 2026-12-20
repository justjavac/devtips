---
title: "PowerShell：管道传的是对象，不是文本"
slug: ps-object-pipeline
summary: "PowerShell 管道传对象属性，Select/Where 直接挑字段，不用切割文本。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-11-18
publishedAt: 2026-11-18
tags: [powershell, 管道, 效率]
draft: true
---

## 操作

```powershell
Get-Process | Select-Object Name, CPU, WorkingSet -First 5
Get-ChildItem *.log | Where-Object Length -gt 10MB
Get-Process | Sort-Object WorkingSet -Descending | Select-Object -First 10 Name
```

和 cmd 的本质区别：cmd 管道流的是**字符串**，PowerShell 流的是**对象**——`Length`、`CPU` 这些属性可以直接比较、排序、求和，不用 `findstr` 加手工切割。

## 注意事项

- 属性名写错不报错、只输出空白，先 `Get-Member` 看对象有哪些属性。
- 把对象传给只认文本的原生命令时会被转成字符串，注意类型变化。
- 已实测：三条命令在 PowerShell 5.1 与 7.7 均正常输出。
