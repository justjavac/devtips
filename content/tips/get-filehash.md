---
title: "PowerShell：Get-FileHash 算哈希还能批量查重"
slug: get-filehash
summary: "Get-FileHash 默认 SHA256，批量算完按哈希分组，重复文件立刻现形。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-11-24
publishedAt: 2026-11-24
tags: [powershell, 哈希, 文件管理]
---

## 操作

```powershell
Get-FileHash .\setup.exe                      # 默认 SHA256
Get-FileHash .\* -Algorithm MD5               # 批量 + 指定算法
# 找重复文件：同哈希即同内容
Get-ChildItem -Recurse -File | Get-FileHash |
  Group-Object Hash | Where-Object Count -gt 1
```

## 注意事项

- 批量算大文件要读全盘，机械盘上耐心等。
- Hash 字符串对比不区分大小写。
- 已实测：本机单文件与批量哈希计算正常，重复文件分组正确。
