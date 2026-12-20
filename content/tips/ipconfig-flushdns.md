---
title: "网络：ipconfig /flushdns 清 DNS 缓存"
slug: ipconfig-flushdns
summary: "域名改了 IP 还连旧地址？ipconfig /flushdns 清本机 DNS 缓存立生效。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-22
publishedAt: 2026-11-22
tags: [网络, dns, 排障]
draft: true
---

## 操作

```bat
ipconfig /flushdns          :: 清空本机 DNS 解析缓存
ipconfig /displaydns        :: 查看当前缓存内容
ipconfig /registerdns       :: 重新向 DNS 服务器注册本机记录（域环境用）
```

改完 hosts、切了 DNS 服务器、网站换 IP 后还连旧地址——先清缓存。

## 注意事项

- 浏览器有自己的 DNS 缓存（chrome://net-internals/#dns），系统清了浏览器可能还在缓存。
- 公司内网域控机器别乱 `/registerdns`。
- 已实测：本机 flushdns 执行成功；displaydns 命令可用（本机缓存当前为空）。
