---
title: "PowerShell 改 JSON：读、改、写回三步"
slug: ps-json-edit
summary: "Get-Content 读 JSON 成对象，改属性后 ConvertTo-Json 写回，配置文件脚本化。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-12-03
publishedAt: 2026-12-03
tags: [powershell, json, 配置文件]
draft: true
---

## 操作

```powershell
$cfg = Get-Content config.json -Raw | ConvertFrom-Json
$cfg.debug = $false
$cfg | ConvertTo-Json -Depth 5 | Set-Content config.json -Encoding UTF8
```

## 注意事项

- `-Raw` 一次性读入整个文件（PS3+），逐行读会拼错。
- 写回会**重排格式**（缩进、键序可能变化），需要保留原格式就用文本替换或专门库。
- 已实测：本机对测试 config.json 读-改-写回，字段更新正确。
