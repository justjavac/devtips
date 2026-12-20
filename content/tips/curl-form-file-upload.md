---
title: 'curl：模拟表单上传文件（-F 参数）'
slug: curl-form-file-upload
summary: 'curl -F "file=@路径" 模拟网页 multipart/form-data 表单上传文件。'
category: dev-basics
tools: ['curl']
toolVersion: 'curl 8.x'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['curl', '上传', '网络']
draft: true
---

## 操作

```bash
curl.exe -F "file=@C:/test/report.pdf" -F "category=docs" https://api.example.com/upload
```

- `@` 表示读取文件内容上传；
- `type=image/png` 可加在文件名后手动指定 MIME（如 `file=@a.bin;type=image/png`）。

## 注意事项

- `-F` 会自动生成 `multipart/form-data` 边界头，**不要**手动加 `-H "Content-Type: multipart/form-data"`（手动加会漏 boundary 导致服务端解析失败）。
- 验证方式：curl -F multipart 规范与官方手册核对。
