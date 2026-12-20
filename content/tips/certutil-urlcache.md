---
title: "certutil -urlcache：清空证书缓存"
slug: certutil-urlcache
summary: "certutil -urlcache * delete 清理 CRL/OCSP 缓存，证书更新后排查用。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-24
publishedAt: 2026-09-24
tags: [windows, 证书, 排障]
draft: true
---

## 操作

```bat
certutil -urlcache                    :: 查看缓存的证书/CRL
certutil -urlcache * delete           :: 清空缓存（需管理员）
```

## 注意事项

- 更新根证书或自签名证书后 HTTPS 仍报错，清一下缓存再试。
- 已实测：本机 urlcache 查询正常输出。
