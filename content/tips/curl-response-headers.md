---
title: curl 检查 HTTPS 响应头与安全头
slug: curl-response-headers
summary: curl -I 看 HTTP 响应头，快速核对缓存、CORS 与 Content-Type 是否配错。
category: network-security
tools:
  - curl
toolVersion: curl 8.x
verifiedAt: 2026-02-28
publishedAt: 2026-02-28
tags:
  - 网络
  - curl
  - 排障
---

## 操作

```bash
curl.exe -sI https://example.com
```

重点看：`HTTP/` 状态码、`content-type`（脚本/图片 MIME 错会无法加载）、`access-control-allow-origin`、`cache-control`（更新发版后页面不刷新常因它）。

## 注意事项

- 查看跳转头加 `-L` 跟随重定向。
- 已实测：本机 curl.exe 正常返回响应头。
