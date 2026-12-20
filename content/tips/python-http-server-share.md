---
title: 'Python：一行命令把当前目录变成静态服务器'
slug: python-http-server-share
summary: 'python -m http.server 秒开本地静态服务，局域网手机扫码/输 IP 就能预览页面。'
category: dev-basics
tools: ['python']
toolVersion: 'Python 3.13'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['Python', '效率', '工具']
draft: true
---

## 操作

```bash
python -m http.server 8080
# 指定端口和绑定的地址（允许局域网访问）：
python -m http.server 8080 --bind 0.0.0.0
```

浏览器访问 `http://localhost:8080`。按 `Ctrl + C` 停止。

## 注意事项

- 默认目录是整个当前目录——**不要在放着密钥、代码仓库的目录里直接开**，建个干净目录放要分享的文件再开。
- 已实测：本机 Python 3.13 `python -m http.server` 启动与请求正常。
