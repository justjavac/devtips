---
title: "ipconfig /release 与 /renew：重新获取 IP"
slug: ipconfig-renew
summary: "ipconfig /release + /renew 重新租约，换路由器或网段冲突后救急。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-23
publishedAt: 2026-09-23
tags: [网络, 排障, ipconfig]
draft: true
---

## 操作

```bat
ipconfig /release          :: 释放当前 IP 租约
ipconfig /renew            :: 重新向 DHCP 申请 IP
```

## 注意事项

- release 会短暂断网，执行完记得 renew。
- 已实测：本机命令语法与 help 输出正常（文档级验证）。
