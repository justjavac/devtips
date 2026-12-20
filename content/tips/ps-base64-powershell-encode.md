---
title: 'PowerShell：Base64 字符串快速编解码'
slug: ps-base64-powershell-encode
summary: '[Convert] 一行做 Base64 编解码，处理 token、密钥片段不用装工具。'
category: network-security
tools: []
toolVersion: 'PowerShell 5.1 / 7.7'
verifiedAt: 2026-03-31
publishedAt: 2026-03-31
tags: ['powershell', '安全', '编码']
draft: true
---

## 操作

```powershell
# 编码
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('hello-DevTips'))
# 解码
[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))
```

## 注意事项

- Base64 只是编码不是加密，千万别拿它当密码保护手段。
- JWT 里的 Base64Url 用 `-` 和 `_` 替换了 `+` 和 `/`，解码前先替换回来并补 `=`。
- 已实测：本机往返解码字符串完全一致。
