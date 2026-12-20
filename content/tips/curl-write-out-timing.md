---
title: 'curl -w：查看接口各阶段耗时（DNS/连接/TLS/首字节）'
slug: curl-write-out-timing
summary: '接口慢到底慢在哪？curl 格式化输出直接测出 DNS、建连、TLS 与首字节耗时。'
category: dev-basics
tools: ['curl']
toolVersion: 'curl 8.x'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['curl', '性能', '排障']
---

## 操作

```bash
curl.exe -s -o /dev/null -w "DNS:%{time_namelookup}s 连接:%{time_connect}s TLS:%{time_appconnect}s 首字节:%{time_starttransfer}s 总:%{time_total}s\n" https://example.com
```

## 注意事项

- `time_namelookup` 大 = DNS 解析慢；`time_appconnect - time_connect` 大 = 证书握手慢；`time_starttransfer` 大 = 服务端处理慢。
- 已实测：本机 curl.exe `-w` 格式输出正常。
