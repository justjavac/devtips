---
title: "PowerShell：常用运算符速查"
slug: ps-operators
summary: "-eq/-ne/-gt/-lt 比较，-like/-match 匹配，-in/-contains 成员判断。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-13
publishedAt: 2026-10-13
tags: [powershell, 入门, 语法]
draft: true
---

## 操作

| 运算符 | 含义 |
| --- | --- |
| `-eq` / `-ne` | 等于 / 不等于 |
| `-gt` / `-ge` / `-lt` / `-le` | 大于 / 大于等于 / 小于 / 小于等于 |
| `-like` / `-notlike` | 通配符匹配（`*`、`?`） |
| `-match` / `-notmatch` | 正则匹配 |
| `-in` / `-contains` | 成员判断 |

## 注意事项

- 运算符大小写不敏感（默认），加 `-c` 前缀区分大小写（如 `-ceq`）。
- 已实测：本机各运算符求值正确。
