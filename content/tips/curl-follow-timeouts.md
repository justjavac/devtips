---
title: curl 下载大文件：超时与重试参数
slug: curl-follow-timeouts
summary: curl 加 --retry 与 --max-time，网络抖动或接口假死不再无限挂着。
category: network-security
tools:
  - curl
toolVersion: curl 8.x
verifiedAt: 2026-04-30
publishedAt: 2026-04-30
tags:
  - 网络
  - curl
  - 效率
---

## 操作

```bash
curl.exe -L --retry 3 --retry-delay 2 --connect-timeout 10 --max-time 300 -o file.zip https://example.com/file.zip
```

- `--connect-timeout`：建立连接超时（秒）；
- `--max-time`：整次请求最长耗时；
- `--retry`：遇到瞬时错误自动重试次数。

## 注意事项

- 断点续传下载中断的大文件可加 `-C -`。
- 已实测：本机 curl.exe 超时参数正常工作。
