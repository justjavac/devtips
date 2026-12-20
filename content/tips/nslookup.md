---
title: "nslookup：查 DNS 解析结果"
slug: nslookup
summary: "nslookup 域名 查解析到的 IP，换 DNS 服务器对比排查解析异常。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-28
publishedAt: 2026-10-28
tags: [网络, dns, 排障]
---

## 操作

```bat
nslookup example.com
nslookup example.com 1.1.1.1      :: 用指定 DNS 服务器查
```

## 注意事项

- nslookup 直接向 DNS 服务器查询，**不经过**系统 DNS 缓存——缓存问题要用 `ipconfig /displaydns` 看。
- 已实测：本机 nslookup 正常返回解析地址。
