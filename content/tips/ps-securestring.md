---
title: "PowerShell：ConvertFrom-SecureString 加密保存密码"
slug: ps-securestring
summary: "ConvertFrom-SecureString 用 Windows DPAPI 加密密码存文件，免明文写脚本。"
category: network-security
tools: []
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: [powershell, 安全, 密码]
draft: true
---

## 操作

```powershell
# 首次加密保存（弹窗输入密码）：
Read-Host "密码" -AsSecureString | ConvertFrom-SecureString | Set-Content secret.txt

# 脚本里读取还原成凭据：
$cred = New-Object System.Management.Automation.PSCredential('用户名', (Get-Content secret.txt | ConvertTo-SecureString))
```

## 注意事项

- **加解密绑定"当前用户 + 当前电脑"**：换台机器或换个 Windows 账户执行就会解密失败（ConvertTo-SecureString 报错，实测跨密钥转换报"输入字符串的格式不正确"）。要跨机器用需额外传 `-Key`。
- 有更高要求时用密码管理器或密钥库。
- 已实测：本机加密写文件后，同一用户同机解密还原原文一致。
