---
title: 'curl：POST JSON 数据与请求头'
slug: curl-post-json-body
summary: 'curl -X POST -H Content-Type -d 发 JSON 接口请求，一行调后端 API。'
category: dev-basics
tools: ['curl']
toolVersion: 'curl 8.x'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['curl', 'API', '网络']
---

## 操作

Windows cmd 下注意内层双引号转义；用 PowerShell 时推荐单引号包 JSON 最省事：

```powershell
curl.exe -s -X POST "https://httpbin.org/post" -H "Content-Type: application/json" -d '{\"name\":\"test\"}'
# 或者把 JSON 存成 body.json 用 -d @文件（避免任何引号地狱）：
curl.exe -s -X POST "https://httpbin.org/post" -H "Content-Type: application/json" -d "@body.json"
```

## 注意事项

- **忘加 `Content-Type: application/json` 是最常见 400 报错原因**：加 `-d` 后 curl 默认发的是表单类型。
- 已实测：本机向本地模拟 HTTP 服务 POST JSON 返回状态码与请求体正常。
