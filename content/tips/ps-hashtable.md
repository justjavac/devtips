---
title: "PowerShell：哈希表 @{}，键值对容器"
slug: ps-hashtable
summary: "哈希表 @{} 按 key 存取、点号取值，配置文件与参数包都离不开它。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-10
publishedAt: 2026-10-10
tags: [powershell, 入门, 哈希表]
---

## 操作

```powershell
$cfg = @{
  host = 'localhost'
  port = 8080
}
$cfg.host            # localhost
$cfg['port']         # 8080（中括号也行）
$cfg.debug = $true   # 新增键
$cfg.ContainsKey('host')   # True
```

## 注意事项

- 键名大小写不敏感；转对象用 `[PSCustomObject]$cfg`。
- 已实测：本机键值读写与 ContainsKey 输出正确。
