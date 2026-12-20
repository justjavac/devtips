---
title: "certutil：命令行 Base64 编码与解码文件"
slug: certutil-base64
summary: "certutil -encode 把文件转成 Base64，-decode 还原，不装任何工具。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: [windows, 编码, 效率]
draft: true
---

## 操作

```bat
certutil -encode data.bin data.b64          :: 编码为 Base64 文件
certutil -decode data.b64 data-restored.bin :: 解码还原
```

`certutil` 自带 `-----BEGIN CERTIFICATE-----` 风格首尾标记，对拷过配置/证书/密钥文本很有用；`certutil -hashfile` 算哈希（本站另篇）也是它。

## 注意事项

- 生成的首尾 `BEGIN/END` 行放在普通邮件正文里发送时，对方直接 `-decode` 即可，certutil 会自动忽略标记行。
- 已实测：本机 encode→decode 往返后 SHA256 哈希完全一致。
