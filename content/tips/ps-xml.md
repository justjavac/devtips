---
title: "PowerShell：XML 文件读写与节点修改"
slug: ps-xml
summary: "Get-Content 读 XML 成对象，点号改节点，Save() 写回，配置修改脚本化。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-09-08
publishedAt: 2026-09-08
tags: [powershell, 实战, xml]
draft: true
---

## 操作

```powershell
[xml]$x = Get-Content app.config
$x.configuration.connectionString = 'new-value'
$x.Save('app.config')
# 查节点
$x.SelectSingleNode('//appSettings/add').value
```

## 注意事项

- 写回前先备份原文件；属性大小写按 XML 原文匹配。
- 已实测：本机 XML 节点修改与 Save 往返正常。
