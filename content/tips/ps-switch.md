---
title: "PowerShell：switch 多分支匹配"
slug: ps-switch
summary: "switch 比连环 if 清爽，支持 -Wildcard 通配、-Regex 正则、-CaseSensitive。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-11
publishedAt: 2026-10-11
tags: [powershell, 入门, 语法]
draft: true
---

## 操作

```powershell
switch ($action) {
  'start'  { '启动' }
  'stop'   { '停止' }
  default  { '未知' }
}
# 通配符
switch -Wildcard ($name) { '*.log' { '日志' } }
# 正则
switch -Regex ($input) { '^\d+$' { '纯数字' } }
```

## 注意事项

- 数组元素会逐个匹配，不想要就加 `-CaseSensitive` 或转字符串。
- 已实测：本机精确/通配/正则三种匹配均正确。
