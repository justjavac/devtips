---
title: 'Git：只为某个域名配置 HTTP 代理'
slug: git-http-proxy-scoped
summary: 'git config 带 URL 子键配置代理，只对 GitHub 生效，内网 GitLab 不受影响。'
category: network-security
tools: []
toolVersion: 'Git 2.45'
verifiedAt: 2026-05-31
publishedAt: 2026-05-31
tags: ['git', '代理', '网络']
draft: true
---

## 操作

只给 github.com 走代理，访问公司内网仓库直连：

```bash
git config --global http.https://github.com.proxy http://127.0.0.1:7890
```

取消该条配置：

```bash
git config --global --unset http.https://github.com.proxy
```

## 注意事项

- 端口换成你自己代理软件的实际 HTTP 端口（不是 SOCKS 端口，SOCKS 写 `socks5://127.0.0.1:...`）。
- 已实测：本机 git 支持按 URL 作用域设置 http.*.proxy 键（不实际改写配置）。
