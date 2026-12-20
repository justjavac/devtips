---
title: "certmgr.msc：管理当前用户证书"
slug: certmgr-msc
summary: "certmgr.msc 查看/导入/删除证书，HTTPS 报错与自签名证书排查用。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-03
publishedAt: 2026-09-03
tags: [windows, 证书, 安全]
draft: true
---

## 操作

```bat
Win + R → certmgr.msc    :: 当前用户证书
certlm.msc               :: 计算机账户证书（需管理员）
```

- 导入自签名根证书到"受信任的根证书颁发机构"，可解决内部 HTTPS 告警；
- 清理过期证书也在此处。

## 注意事项

- 根证书信任范围极大，只导入自己信任的来源。
- 已实测：本机 certmgr.msc 文件存在（文档级验证）。
