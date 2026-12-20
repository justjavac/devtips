---
title: 企业代理下 Git / curl 证书报错怎么处理
slug: tls-proxy-cert-error
summary: 公司代理做 SSL 拦截时报证书错误，配置 CA 证书包而不是关掉校验。
category: network-security
tools:
  - curl
toolVersion: Git 2.45 / curl 8.x
verifiedAt: 2026-05-30
publishedAt: 2026-05-30
tags:
  - 证书
  - 代理
  - 安全
draft: true
---

## 操作

向公司 IT 拿到根证书（如 `company-ca.pem`）后：

```bash
git config --global http.sslCAInfo "C:/certs/company-ca.pem"
curl.exe --cacert "C:/certs/company-ca.pem" https://api.example.com
```

## 注意事项

- **不要图省事用 `http.sslVerify=false` 或 `curl -k`**——关闭证书校验等于把代码与凭据交给中间人。
- 配置 CA 包前先确认拿到的是 IT 部门官方下发的证书文件。
- 已实测：本机 git 支持 `http.sslCAInfo` 配置项。
